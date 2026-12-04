/**
 * Enhanced water High: the planar mirror (dreamweave/gfx/water/mirror.ts, mirrorMath.ts; plan
 * docs/superpowers/plans/2026-12-02-enhanced-water.md, section 3.4 and the 1M row of section 5).
 *
 * Math: the reflected camera, the oblique near plane on the water plane, dwWaMirrorMat against projecting through the
 * mirror camera, the target size. H: scoring, hysteresis, the minimum, the camera below the plane. The pass, with a
 * stub renderer: every skip renders nothing, renderer state is restored (also on a throw), the render and the compiles
 * run inside retailOnly, water roles are never proxied, a new material stays hidden until its compileAsync resolves,
 * `after` zeroes and binds the dummy, and the every-2nd-frame lever renders on alternate frames only.
 */
import { createShadowsPhase } from '../packages/renderer/src/dreamweave/gfx/shadows/index.js';
import { addSunAimHook } from '../packages/renderer/src/dreamweave/gfx/shadows/sunAim.js';
import { angleDeg, skyWithSun } from './_harness/sunDisc.js';
import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NO_EFFECTS, type GfxEffects } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { NULL_ENV, type GfxReflectables, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxFrameContext } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import type { WaterBlockSummary } from '../packages/renderer/src/dreamweave/gfx/water/contract.js';
import { WATER_MIRROR_CLIP_LIFT_M, WATER_MIRROR_FREE_AFTER_MS, WATER_MIRROR_HYSTERESIS, WATER_MIRROR_SCALE } from '../packages/renderer/src/dreamweave/gfx/water/constants.js';
import {
  createMirrorDummy, WATER_MIRROR_LEVERS, WATER_MIRROR_MIN_SCORE, WATER_MIRROR_QUARTER_SCALE, WATER_MIRROR_VISIBLE_OFF,
  WATER_MIRROR_REFINE, WATER_MIRROR_VISIBLE_ON, WaterMirror, type MirrorUniformSink, type WaterTerrainSource,
} from '../packages/renderer/src/dreamweave/gfx/water/mirror.js';
import { WATER_VIS_MAX_SAMPLES, WATER_VIS_SAMPLES, WaterEntryTable, WaterVisibilityEstimator } from '../packages/renderer/src/dreamweave/gfx/water/mirrorVisibility.js';
import { WaterField, idOf } from '../packages/renderer/src/dreamweave/gfx/water/field.js';
import { fieldSize } from '../packages/renderer/src/dreamweave/gfx/water/contract.js';
import type { GfxTerrainBlock } from '../packages/renderer/src/dreamweave/gfx/env.js';
import {
  applyObliqueNearPlane, MIRROR_BIAS, mirrorTargetSize, mirrorTextureMatrix, mirrorViewProjection, pickMirrorHeight,
  reflectCamera, scoreWaterHeights,
} from '../packages/renderer/src/dreamweave/gfx/water/mirrorMath.js';
import { recordTerrainMaterial, resetWaterMaterialsForTests } from '../packages/renderer/src/dreamweave/gfx/water/registry.js';

// ------------------------------------------------------------------------------------------------ helpers

function mainCamera(pos: [number, number, number], look: [number, number, number]): THREE.PerspectiveCamera {
  const c = new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 4000);
  c.position.set(...pos);
  c.lookAt(new THREE.Vector3(...look));
  c.updateMatrixWorld(true);
  return c;
}

function mirrorFor(main: THREE.PerspectiveCamera, h: number): THREE.PerspectiveCamera {
  const mc = new THREE.PerspectiveCamera();
  reflectCamera(main.matrixWorld, h, mc);
  mc.projectionMatrix.copy(main.projectionMatrix);
  applyObliqueNearPlane(mc.projectionMatrix, mc.matrixWorldInverse, h);
  return mc;
}

function ndc(cam: THREE.Camera, p: THREE.Vector3): THREE.Vector4 {
  const v = new THREE.Vector4(p.x, p.y, p.z, 1).applyMatrix4(cam.matrixWorldInverse).applyMatrix4(cam.projectionMatrix);
  return new THREE.Vector4(v.x / v.w, v.y / v.w, v.z / v.w, v.w);
}

const summary = (h: number, min: [number, number], max: [number, number], cells: number, id = 1): WaterBlockSummary => ({
  id, heights: [{ height: h, min: { x: min[0], y: h, z: min[1] }, max: { x: max[0], y: h, z: max[1] }, cells }],
});

// ------------------------------------------------------------------------------------------------ math

describe('water mirror math: the reflected camera', () => {
  it('sits at the reflection of the camera about y = H, looking along the reflected direction, as a proper rotation', () => {
    const main = mainCamera([10, 30, 5], [60, 4, -20]);
    const mc = new THREE.PerspectiveCamera();
    reflectCamera(main.matrixWorld, 2, mc);
    expect(mc.position.x).toBeCloseTo(10, 9);
    expect(mc.position.y).toBeCloseTo(2 * 2 - 30, 9);
    expect(mc.position.z).toBeCloseTo(5, 9);
    const fwdMain = new THREE.Vector3(0, 0, -1).transformDirection(main.matrixWorld);
    const fwdMirror = new THREE.Vector3(0, 0, -1).transformDirection(mc.matrixWorld);
    expect(fwdMirror.x).toBeCloseTo(fwdMain.x, 9);
    expect(fwdMirror.y).toBeCloseTo(-fwdMain.y, 9);
    expect(fwdMirror.z).toBeCloseTo(fwdMain.z, 9);
    expect(mc.matrixWorld.determinant()).toBeGreaterThan(0); // no handedness flip, so face culling is unchanged
  });

  it('a point on the water plane in view lands on the oblique near plane; above is kept, below is clipped', () => {
    const H = 3;
    const main = mainCamera([0, 25, 0], [80, 0, 40]);
    const mc = mirrorFor(main, H);
    for (const [x, z] of [[60, 30], [120, 70], [40, 10], [200, 90]] as const) {
      const on = ndc(mc, new THREE.Vector3(x, H, z));
      expect(on.w).toBeGreaterThan(0);
      expect(on.z).toBeCloseTo(-1, 5);
      const above = ndc(mc, new THREE.Vector3(x, H + 5, z));
      expect(above.z).toBeGreaterThan(-1);
      expect(above.z).toBeLessThan(1);
      const below = ndc(mc, new THREE.Vector3(x, H - 5, z));
      expect(below.z).toBeLessThan(-1);
    }
  });

  it('dwWaMirrorMat maps a main view-space position to the UV of projecting it through the mirror camera', () => {
    const H = -1.5;
    const main = mainCamera([20, 14, -30], [90, -1.5, 10]);
    const mc = mirrorFor(main, H);
    const vp = mirrorViewProjection(mc.projectionMatrix, mc.matrixWorldInverse, new THREE.Matrix4());
    const mat = mirrorTextureMatrix(vp, main.matrixWorld, new THREE.Matrix4());
    for (const p of [new THREE.Vector3(70, 8, 5), new THREE.Vector3(40, 2, 30), new THREE.Vector3(120, 20, -10)]) {
      const view = new THREE.Vector4(p.x, p.y, p.z, 1).applyMatrix4(main.matrixWorldInverse);
      const t = view.applyMatrix4(mat);
      const n = ndc(mc, p);
      expect(t.x / t.w).toBeCloseTo(n.x * 0.5 + 0.5, 6);
      expect(t.y / t.w).toBeCloseTo(n.y * 0.5 + 0.5, 6);
    }
    expect(MIRROR_BIAS.elements[12]).toBe(0.5);
  });

  it('the target is the scale of each axis, shrunk with its aspect to fit 1280 x 720', () => {
    expect(mirrorTargetSize(1920, 1080, 0.5, [1280, 720])).toEqual([960, 540]);
    expect(mirrorTargetSize(2560, 1440, 0.5, [1280, 720])).toEqual([1280, 720]);
    expect(mirrorTargetSize(3840, 2160, 0.5, [1280, 720])).toEqual([1280, 720]);
    expect(mirrorTargetSize(3440, 1440, 0.5, [1280, 720])).toEqual([1280, 535]);
    expect(mirrorTargetSize(1920, 1080, 0.25, [1280, 720])).toEqual([480, 270]);
    expect(mirrorTargetSize(1, 1, 0.25, [1280, 720])).toEqual([1, 1]);
  });
});

describe('water mirror math: choosing H', () => {
  const cam = new THREE.Vector3(0, 10, 0);
  const all = (): boolean => true;

  it('scores cells / max(d, 48)^2 per height, merges heights within 1 cm, and drops boxes out of view', () => {
    const scores = scoreWaterHeights([
      summary(0, [100, -10], [120, 10], 12, 1),       // d = 100 (box at y 0, camera 10 up: sqrt(100^2 + 10^2))
      summary(0.004, [10, -5], [20, 5], 4, 2),          // same plane (within 1 cm), d = sqrt(10^2 + 10^2) -> 48
      summary(5, [-300, -10], [-200, 10], 30, 3),       // out of view below
    ], cam, (b) => b.min.x > 0, 48);
    expect(scores).toHaveLength(1);
    expect(scores[0].height).toBe(0);
    expect(scores[0].score).toBeCloseTo(12 / (100 * 100 + 100) + 4 / (48 * 48), 12);
  });

  it('keeps the current H unless another beats it by more than the hysteresis factor', () => {
    const s = (a: number, b: number) => [{ height: 0, score: a }, { height: 7, score: b }].sort((x, y) => y.score - x.score);
    const min = WATER_MIRROR_MIN_SCORE;
    expect(pickMirrorHeight(s(1, 1.4), 0, min, WATER_MIRROR_HYSTERESIS)).toBe(0);
    expect(pickMirrorHeight(s(1, 1.5), 0, min, WATER_MIRROR_HYSTERESIS)).toBe(0);
    expect(pickMirrorHeight(s(1, 1.51), 0, min, WATER_MIRROR_HYSTERESIS)).toBe(7);
    expect(pickMirrorHeight(s(1, 1.4), null, min, WATER_MIRROR_HYSTERESIS)).toBe(7);
    // the current H out of view: the best wins at once
    expect(pickMirrorHeight([{ height: 7, score: 0.01 }], 0, min, WATER_MIRROR_HYSTERESIS)).toBe(7);
  });

  it('renders nothing below the minimum score', () => {
    expect(pickMirrorHeight([], null, WATER_MIRROR_MIN_SCORE, 1.5)).toBeNull();
    expect(pickMirrorHeight([{ height: 0, score: WATER_MIRROR_MIN_SCORE * 0.99 }], 0, WATER_MIRROR_MIN_SCORE, 1.5)).toBeNull();
    expect(pickMirrorHeight([{ height: 0, score: WATER_MIRROR_MIN_SCORE }], null, WATER_MIRROR_MIN_SCORE, 1.5)).toBe(0);
    // one water cell a landblock away is exactly the minimum
    const one = scoreWaterHeights([summary(0, [192, 0], [192, 0], 1)], new THREE.Vector3(0, 0, 0), all, 48);
    expect(one[0].score).toBeCloseTo(WATER_MIRROR_MIN_SCORE, 15);
  });
});

// ------------------------------------------------------------------------------------------------ the pass

interface Deferred { resolve: () => void; reject: () => void; materials: string[] }

interface StubRenderer {
  info: { autoReset: boolean; render: { calls: number; triangles: number } };
  autoClear: boolean;
  target: THREE.WebGLRenderTarget | null;
  clearC: THREE.Color; alpha: number;
  inRetail: boolean;
  renders: Array<{ scene: string; target: THREE.WebGLRenderTarget | null; inRetail: boolean; autoClear: boolean; alpha: number; drawn: string[]; lights: number }>;
  compiles: Deferred[];
  compileInRetail: boolean[];
  clears: number;
  throwOnRender: boolean;
  getRenderTarget(): THREE.WebGLRenderTarget | null;
  setRenderTarget(t: THREE.WebGLRenderTarget | null): void;
  render(scene: THREE.Scene, camera: THREE.Camera): void;
  getClearColor(c: THREE.Color): THREE.Color;
  getClearAlpha(): number;
  setClearColor(c: THREE.Color, a: number): void;
  clear(color?: boolean, depth?: boolean, stencil?: boolean): void;
  compileAsync(scene: THREE.Object3D, camera: THREE.Camera, target?: THREE.Scene | null): Promise<THREE.Object3D>;
  getDrawingBufferSize(v: THREE.Vector2): THREE.Vector2;
}

/** Mimics three's surface: render() resets info (autoReset) and counts one call per visible mesh. */
function stubRenderer(): StubRenderer {
  const r: StubRenderer = {
    info: { autoReset: true, render: { calls: 0, triangles: 0 } },
    autoClear: true, target: null, clearC: new THREE.Color(0.2, 0.3, 0.4), alpha: 0.5, inRetail: false,
    renders: [], compiles: [], compileInRetail: [], clears: 0, throwOnRender: false,
    getRenderTarget() { return r.target; },
    setRenderTarget(t) { r.target = t; },
    render(scene) {
      if (r.throwOnRender) throw new Error('boom');
      const drawn: string[] = [];
      let lights = 0;
      scene.traverseVisible((o) => { if ((o as THREE.Mesh).isMesh) drawn.push(((o as THREE.Mesh).material as THREE.Material).name); if ((o as THREE.Light).isLight) lights++; });
      r.info.render.calls = drawn.length; r.info.render.triangles = drawn.length * 2;
      r.renders.push({ scene: scene.name, target: r.target, inRetail: r.inRetail, autoClear: r.autoClear, alpha: r.alpha, drawn: drawn.sort(), lights });
    },
    getClearColor(c) { return c.copy(r.clearC); },
    getClearAlpha() { return r.alpha; },
    setClearColor(c, a) { r.clearC.copy(c); r.alpha = a; },
    clear() { r.clears++; },
    compileAsync(scene) {
      const materials: string[] = [];
      scene.traverse((o) => { if ((o as THREE.Mesh).isMesh) materials.push(((o as THREE.Mesh).material as THREE.Material).name); });
      r.compileInRetail.push(r.inRetail);
      return new Promise((resolve, reject) => { r.compiles.push({ resolve: () => resolve(scene), reject: () => reject(new Error('x')), materials }); });
    },
    getDrawingBufferSize(v) { return v.set(1920, 1080); },
  };
  return r;
}

const flush = (): Promise<void> => new Promise((res) => setTimeout(res, 0));

function namedMat(name: string): THREE.MeshLambertMaterial {
  const m = new THREE.MeshLambertMaterial();
  m.name = name;
  return m;
}

interface World {
  scene: THREE.Scene;
  reflectables: GfxReflectables;
  sun: THREE.DirectionalLight;
  ambient: THREE.AmbientLight;
  mats: Record<'waterBase' | 'waterOverlay' | 'landBase' | 'landOverlay' | 'building', THREE.Material>;
}

/** Terrain pool meshes of each role plus one pooled building, in a scene, with the materials recorded. */
function world(): World {
  const scene = new THREE.Scene();
  const geo = new THREE.PlaneGeometry(10, 10);
  const mats = {
    waterBase: namedMat('waterBase'), waterOverlay: namedMat('waterOverlay'), landBase: namedMat('landBase'),
    landOverlay: namedMat('landOverlay'), building: namedMat('building'),
  };
  recordTerrainMaterial(mats.waterBase, { terrainType: 0x11, role: 'base', coarse: false });
  recordTerrainMaterial(mats.waterOverlay, { terrainType: 0x10, role: 'blend', coarse: false });
  recordTerrainMaterial(mats.landBase, { terrainType: 0x01, role: 'base', coarse: false });
  recordTerrainMaterial(mats.landOverlay, { terrainType: 0x02, role: 'blend', coarse: false });
  const terrain = (['waterBase', 'waterOverlay', 'landBase', 'landOverlay'] as const).map((k) => {
    const m = new THREE.Mesh(geo, mats[k]);
    m.name = k;
    m.frustumCulled = false;
    scene.add(m);
    return m;
  });
  const bld = new THREE.InstancedMesh(geo, mats.building, 4);
  bld.count = 2;
  bld.name = 'bldginst';
  scene.add(bld);
  const sun = new THREE.DirectionalLight(0xffeedd, 1.2);
  sun.position.set(100, 200, 50);
  scene.add(sun);
  const ambient = new THREE.AmbientLight(0x404040, 0.6);
  scene.add(ambient);
  scene.updateMatrixWorld(true);
  return { scene, sun, ambient, mats, reflectables: { version: 1, terrain, buildings: [bld] } };
}

const HIGH: GfxEffects = { ...NO_EFFECTS, water: true, waterdetail: true, watermirror: true };
const MEDIUM: GfxEffects = { ...NO_EFFECTS, water: true, waterdetail: true };

/** River water at y = 0 ahead of a camera at y = 20 looking along +x. */
const RIVER = [summary(0, [100, -20], [200, 20], 16)];

/** renderEvery defaults to 1 here (most tests count every frame); `shipped` builds the mirror with no levers at all. */
function setup(o: {
  summaries?: WaterBlockSummary[]; summariesFn?: () => Iterable<WaterBlockSummary>; terrain?: WaterTerrainSource; realClock?: boolean;
  renderEvery?: number; shipped?: boolean; retail?: 'wrap' | 'drop';
} = {}) {
  const w = world();
  const r = stubRenderer();
  const uniforms: MirrorUniformSink = { mirror: { value: createMirrorDummy() }, mirrorMat: { value: new THREE.Matrix4() }, mirrorH: { value: 0 }, mirrorOn: { value: 0 } };
  let clock = 0;
  const mirror = new WaterMirror({
    uniforms, summaries: o.summariesFn ?? (() => o.summaries ?? RIVER), now: o.realClock ? undefined : () => clock, terrain: o.terrain,
    levers: o.shipped ? undefined : { renderEvery: o.renderEvery ?? 1 },
    retailOnly: <T>(fn: () => T): T => {
      if (o.retail === 'drop') return undefined as T;
      r.inRetail = true;
      try { return fn(); } finally { r.inRetail = false; }
    },
  });
  const camera = mainCamera([0, 20, 0], [150, 0, 0]);
  const envOver: Partial<GfxWorldEnv> = { sun: () => w.sun, ambient: () => w.ambient, reflectables: () => w.reflectables };
  const ctx = (frame: number, over: { effects?: GfxEffects; env?: Partial<GfxWorldEnv>; camera?: THREE.Camera } = {}): GfxFrameContext => ({
    renderer: r as never, scene: w.scene, camera: over.camera ?? camera, effects: over.effects ?? HIGH,
    env: { ...NULL_ENV, ...envOver, ...over.env }, frame,
  });
  return { w, r, uniforms, mirror, camera, ctx, tick: (ms: number) => { clock += ms; } };
}

/** Run frames until every compile has resolved, then return the next frame number. */
async function warm(s: ReturnType<typeof setup>, frame = 1): Promise<number> {
  s.mirror.before(s.ctx(frame)); s.mirror.after();
  for (const c of s.r.compiles) c.resolve();
  await flush();
  return frame + 1;
}

beforeEach(() => resetWaterMaterialsForTests());
afterEach(() => resetWaterMaterialsForTests());

describe('water mirror pass: skips render nothing', () => {
  const cases: Array<[string, (s: ReturnType<typeof setup>, f: number) => GfxFrameContext, string]> = [
    ['shed or inactive (Medium in force)', (s, f) => s.ctx(f, { effects: MEDIUM }), 'off'],
    ['sealed interior', (s, f) => s.ctx(f, { env: { sealedInterior: () => true } }), 'sealed'],
    ['indoor view drawing', (s, f) => s.ctx(f, { env: { indoorView: () => true } }), 'indoor'],
    ['orthographic camera', (s, f) => s.ctx(f, { camera: new THREE.OrthographicCamera() }), 'camera'],
  ];
  for (const [name, make, reason] of cases) {
    it(`${name}: no render, no compile, uniforms off`, async () => {
      const s = setup();
      const f = await warm(s);
      s.mirror.before(s.ctx(f)); s.mirror.after();
      const renders = s.r.renders.length, compiles = s.r.compiles.length;
      expect(renders).toBe(1); // the control: the same setup does render
      s.mirror.before(make(s, f + 1));
      expect(s.r.renders.length).toBe(renders);
      expect(s.r.compiles.length).toBe(compiles);
      expect(s.uniforms.mirrorOn.value).toBe(0);
      expect(s.uniforms.mirror.value).toBe(s.mirror.dummy);
      expect(s.mirror.report().reason).toBe(reason);
    });
  }

  it('no water in view: nothing renders', async () => {
    const s = setup({ summaries: [summary(0, [-300, -20], [-200, 20], 16)] }); // behind the camera
    s.mirror.before(s.ctx(1));
    expect(s.r.renders).toHaveLength(0);
    expect(s.r.compiles).toHaveLength(0);
    expect(s.uniforms.mirrorOn.value).toBe(0);
    expect(s.mirror.report().reason).toBe('nowater');
  });

  it('camera not above H + 0.05: nothing renders', async () => {
    const s = setup({ summaries: [summary(20, [100, -20], [200, 20], 16)] });
    // camera at 20, looking slightly down: the plane at 20 is in view but the camera is on it
    s.mirror.before(s.ctx(1, { camera: mainCamera([0, 20.04, 0], [150, 0, 0]) }));
    expect(s.r.renders).toHaveLength(0);
    expect(s.mirror.report()).toMatchObject({ reason: 'below', H: 20 });
    expect(s.uniforms.mirrorOn.value).toBe(0);
  });
});

describe('water mirror pass: nothing to draw', () => {
  it('every gate passed, nothing compiling, no reflectable at all: nothing-to-draw (settled), never compiling forever', async () => {
    const s = setup();
    const empty = { env: { reflectables: () => ({ version: 9, terrain: [], buildings: [] }) } };
    for (let f = 1; f <= 4; f++) { s.mirror.before(s.ctx(f, empty)); s.mirror.after(); }
    await flush();
    expect(s.mirror.report()).toMatchObject({ reason: 'nothing-to-draw', pendingCompiles: 0, rendered: false });
    expect([s.r.renders.length, s.uniforms.mirrorOn.value]).toEqual([0, 0]);
  });
});

describe('water mirror pass: every compile rejected', () => {
  it('reads error (never nothing-to-draw) on the frames after its compiles fail, so a warm cannot call it settled', async () => {
    const s = setup();
    s.mirror.before(s.ctx(1)); s.mirror.after();
    expect(s.mirror.report()).toMatchObject({ reason: 'compiling', pendingCompiles: 3 });
    for (const c of s.r.compiles) c.reject();
    await flush();
    for (let f = 2; f <= 4; f++) {
      s.mirror.before(s.ctx(f)); s.mirror.after();
      expect(s.mirror.report(), `frame ${f}`).toMatchObject({ reason: 'error', pendingCompiles: 0, rendered: false });
    }
    expect([s.r.renders.length, s.uniforms.mirrorOn.value]).toEqual([0, 0]);
  });
});

describe('water mirror pass: land at exactly H (the shore-flicker fix, 2026-12-03)', () => {
  /** The world plane the mirror camera's near clip (clip z >= -w) keeps the positive side of, normalized. */
  function nearClipPlane(cam: THREE.Camera): THREE.Vector4 {
    const m = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse).elements;
    // Rows 2 and 3 of the column-major clip matrix: z + w >= 0.
    const v = new THREE.Vector4(m[2] + m[3], m[6] + m[7], m[10] + m[11], m[14] + m[15]);
    return v.multiplyScalar(1 / Math.hypot(v.x, v.y, v.z));
  }

  /** Every carrier render's camera, copied (the mirror reuses one camera). */
  function captureCameras(s: ReturnType<typeof setup>): THREE.PerspectiveCamera[] {
    const seen: THREE.PerspectiveCamera[] = [];
    const render = s.r.render.bind(s.r);
    s.r.render = (scene, camera) => { seen.push((camera as THREE.PerspectiveCamera).clone()); render(scene, camera); };
    return seen;
  }

  it('the near clip plane is horizontal and lifted WATER_MIRROR_CLIP_LIFT_M above H; the reflection stays about H', async () => {
    expect(WATER_MIRROR_CLIP_LIFT_M).toBeGreaterThan(0.01); // well clear of float rounding at view distances
    expect(WATER_MIRROR_CLIP_LIFT_M).toBeLessThan(0.5); // land one retail height step (2 m) up still reflects
    const s = setup();
    const cams = captureCameras(s);
    let f = await warm(s);
    s.mirror.before(s.ctx(f++)); s.mirror.after();
    expect(cams).toHaveLength(1);
    const pl = nearClipPlane(cams[0]);
    expect(Math.abs(pl.x)).toBeLessThan(1e-9);
    expect(Math.abs(pl.z)).toBeLessThan(1e-9);
    expect(pl.y).toBeGreaterThan(0); // keeps what is above
    expect(-pl.w / pl.y).toBeCloseTo(0 + WATER_MIRROR_CLIP_LIFT_M, 6); // RIVER's H is 0
    expect(cams[0].position.y).toBeCloseTo(-20, 9); // the camera at 20 reflected about H = 0, not about the lifted plane
    expect(s.uniforms.mirrorH.value).toBe(0);
  });

  it('over a slow pan, land exactly on H is clipped on every frame (never decided by rounding), land 2 m up is kept', async () => {
    const s = setup();
    const cams = captureCameras(s);
    let f = await warm(s);
    const n = 40;
    for (let i = 0; i < n; i++) {
      const yaw = -0.03 + (0.06 * i) / (n - 1);
      const cam = mainCamera([0, 20, 0], [150 * Math.cos(yaw), 0.3 * Math.sin(i), 150 * Math.sin(yaw)]);
      s.mirror.before(s.ctx(f++, { camera: cam })); s.mirror.after();
    }
    expect(cams).toHaveLength(n);
    for (const cam of cams) {
      const pl = nearClipPlane(cam);
      for (const x of [40, 100, 180]) for (const z of [-15, 0, 15]) {
        // Signed world distance from the clip plane: negative is clipped. Unlifted, land on H sat at 0 (on the plane).
        expect(pl.x * x + pl.y * 0 + pl.z * z + pl.w).toBeLessThan(-0.5 * WATER_MIRROR_CLIP_LIFT_M);
        expect(pl.x * x + pl.y * 2 + pl.z * z + pl.w).toBeGreaterThan(1.5);
      }
    }
  });
});

describe('water mirror pass: the carrier', () => {
  it('never proxies the water roles 1-2; land bases, land overlays and buildings are proxied', () => {
    const s = setup();
    s.mirror.before(s.ctx(1));
    const names = s.mirror.proxyList.map((p) => p.src.name).sort();
    expect(names).toEqual(['bldginst', 'landBase', 'landOverlay']);
    // and the compiles asked for are exactly those materials
    expect(s.r.compiles.map((c) => c.materials.join()).sort()).toEqual(['building', 'landBase', 'landOverlay']);
  });

  it('a new material stays hidden until its compileAsync resolves', async () => {
    const s = setup();
    s.mirror.before(s.ctx(1)); s.mirror.after();
    expect(s.r.renders).toHaveLength(0); // everything compiling: nothing drawn, image unbound
    expect(s.mirror.report()).toMatchObject({ reason: 'compiling', pendingCompiles: 3 });
    expect(s.uniforms.mirrorOn.value).toBe(0);
    s.r.compiles.find((c) => c.materials[0] === 'landBase')!.resolve();
    await flush();
    s.mirror.before(s.ctx(2));
    expect(s.r.renders).toHaveLength(1);
    expect(s.r.renders[0].drawn).toEqual(['landBase']);
    expect(s.uniforms.mirrorOn.value).toBe(1);
    s.mirror.after();
    for (const c of s.r.compiles) c.resolve();
    await flush();
    s.mirror.before(s.ctx(3));
    expect(s.r.renders[1].drawn).toEqual(['building', 'landBase', 'landOverlay']);
    expect(s.r.compiles).toHaveLength(3); // each pair compiled once
    expect(s.mirror.report().pendingCompiles).toBe(0);
  });

  it('carries two proxy lights copying the sun and the ambient', async () => {
    const s = setup();
    const f = await warm(s);
    s.mirror.before(s.ctx(f));
    expect(s.r.renders[0].lights).toBe(2);
    const sun = s.mirror.carrier.children.find((o) => (o as THREE.DirectionalLight).isDirectionalLight) as THREE.DirectionalLight;
    expect(sun.matrixWorld.equals(s.w.sun.matrixWorld)).toBe(true);
    expect(sun.intensity).toBe(1.2);
    expect(s.mirror.carrier.fog).toBe(s.w.scene.fog);
    expect(s.mirror.carrier.background).toBeNull();
  });

  it('on High with the sun aimed at the disc (shadows/sunAim.ts), the proxy sun carries the aimed direction; retail after', async () => {
    const s = setup();
    const f = await warm(s);
    const viewer = new THREE.Vector3(0, 20, 0);
    const { group, expected } = skyWithSun(viewer, 133.46, 20);
    const phase = createShadowsPhase();
    const hook = addSunAimHook({ pipeline: { addFrameHook: () => () => {} } as never }, phase.frame);
    const retailPos = s.w.sun.position.clone();
    const ctx = s.ctx(f, { effects: { ...HIGH, shadows: true }, env: { skyObjects: () => group } });
    hook.before(ctx); // the aim hook runs before water's (GFX_FEATURES order)
    try {
      s.mirror.before(ctx);
    } finally { hook.after(); }
    const proxy = s.mirror.carrier.children.find((o) => (o as THREE.DirectionalLight).isDirectionalLight) as THREE.DirectionalLight;
    const proxyDir = new THREE.Vector3().setFromMatrixPosition(proxy.matrixWorld).sub(new THREE.Vector3().setFromMatrixPosition(proxy.target.matrixWorld));
    expect(angleDeg(proxyDir, expected)).toBeLessThan(1e-6);
    expect(angleDeg(proxyDir, retailPos)).toBeGreaterThan(5);
    expect(s.w.sun.position.toArray()).toEqual(retailPos.toArray());
  });
});

describe('water mirror pass: frame state', () => {
  it('renders into the mirror target inside retailOnly and restores target, autoClear, clear colour and alpha', async () => {
    const s = setup();
    const prior = new THREE.WebGLRenderTarget(4, 4);
    s.r.target = prior;
    const f = await warm(s);
    expect(s.r.compileInRetail.every(Boolean)).toBe(true);
    s.mirror.before(s.ctx(f));
    const rec = s.r.renders[0];
    expect(rec.inRetail).toBe(true);
    expect(rec.target).not.toBe(prior);
    expect(rec.target!.width).toBe(960);
    expect(rec.target!.height).toBe(540);
    expect(rec.target!.texture.colorSpace).toBe(THREE.SRGBColorSpace);
    expect((rec.target as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget).toBe(true);
    expect(rec.autoClear).toBe(false);
    expect(rec.alpha).toBe(0);
    expect(s.r.target).toBe(prior);
    expect(s.r.autoClear).toBe(true);
    expect(s.r.alpha).toBe(0.5);
    expect([s.r.clearC.r, s.r.clearC.g, s.r.clearC.b]).toEqual([0.2, 0.3, 0.4]);
    expect(s.mirror.report()).toMatchObject({ rendered: true, reason: 'rendered', H: 0, size: [960, 540], calls: 3, triangles: 6 });
    // Every drawn material is shared with the main scene: gfx-ab attributes the main-scene lookups through this count.
    const drawn = new Set(s.mirror.proxyList.filter((p) => p.proxy.visible).map((p) => p.proxy.material as THREE.Material));
    expect(drawn.size).toBeGreaterThan(0);
    expect(s.mirror.report().sharedMaterials).toBe(drawn.size);
  });

  it('renders only through retailOnly: a retailOnly that never runs its callback draws nothing', async () => {
    const s = setup({ retail: 'drop' });
    s.mirror.before(s.ctx(1));
    expect(s.r.compiles).toHaveLength(0);
    expect(s.r.renders).toHaveLength(0);
  });

  it('binds the image and the matrix after a render; after() zeroes mirrorOn and binds the dummy', async () => {
    const s = setup();
    const f = await warm(s);
    s.mirror.before(s.ctx(f));
    expect(s.uniforms.mirrorOn.value).toBe(1);
    expect(s.uniforms.mirrorH.value).toBe(0);
    expect(s.uniforms.mirror.value).toBe(s.r.renders[0].target!.texture);
    const mc = s.mirror.camera;
    const expected = mirrorTextureMatrix(mirrorViewProjection(mc.projectionMatrix, mc.matrixWorldInverse, new THREE.Matrix4()), s.camera.matrixWorld, new THREE.Matrix4());
    expect(s.uniforms.mirrorMat.value.equals(expected)).toBe(true);
    s.mirror.after();
    expect(s.uniforms.mirrorOn.value).toBe(0);
    expect(s.uniforms.mirror.value).toBe(s.mirror.dummy);
  });

  it('a throw in the render restores the renderer and leaves the uniforms off', async () => {
    const s = setup();
    const f = await warm(s);
    s.r.throwOnRender = true;
    expect(() => s.mirror.before(s.ctx(f))).toThrow('boom');
    expect(s.r.target).toBeNull();
    expect(s.r.autoClear).toBe(true);
    expect(s.r.alpha).toBe(0.5);
    expect(s.uniforms.mirrorOn.value).toBe(0);
    expect(s.uniforms.mirror.value).toBe(s.mirror.dummy);
    expect(s.mirror.report().reason).toBe('error');
    expect(s.mirror.report().sharedMaterials).toBe(0); // nothing is bound
  });

  it('sharedMaterials is 0 after a render that throws (with a count carried just before), and after a free', async () => {
    const s = setup({ renderEvery: 2 });
    let f = await warm(s);
    s.mirror.before(s.ctx(f++)); s.mirror.after(); // renders
    const shared = s.mirror.report().sharedMaterials;
    expect(shared).toBeGreaterThan(0);
    s.mirror.before(s.ctx(f++)); s.mirror.after(); // reuses: carried
    expect(s.mirror.report().sharedMaterials).toBe(shared);
    s.r.throwOnRender = true;
    expect(() => s.mirror.before(s.ctx(f++))).toThrow('boom'); // due to render again, and the render throws
    expect([s.mirror.report().reason, s.mirror.report().sharedMaterials]).toEqual(['error', 0]);
    s.r.throwOnRender = false;
    s.mirror.before(s.ctx(f++)); s.mirror.after(); // renders again
    expect(s.mirror.report().sharedMaterials).toBe(shared);
    s.mirror.free();
    expect(s.mirror.report().sharedMaterials).toBe(0);
  });

  it('before is idempotent per frame', async () => {
    const s = setup();
    const f = await warm(s);
    s.mirror.before(s.ctx(f));
    s.mirror.before(s.ctx(f));
    expect(s.r.renders).toHaveLength(1);
    expect(s.uniforms.mirrorOn.value).toBe(1);
  });

  it('the every-2nd-frame lever renders on alternate frames only, reusing the image between', async () => {
    const s = setup({ renderEvery: 2 });
    let f = await warm(s);
    const rendered: boolean[] = [];
    const shared: number[] = [];
    for (let i = 0; i < 6; i++, f++) {
      const before = s.r.renders.length;
      s.mirror.before(s.ctx(f));
      rendered.push(s.r.renders.length > before);
      shared.push(s.mirror.report().sharedMaterials);
      expect(s.uniforms.mirrorOn.value).toBe(1); // the reused image stays bound
      s.mirror.after();
    }
    expect(rendered).toEqual([true, false, true, false, true, false]);
    // sharedMaterials describes the bound image: carried on the reused frames, and 0 once nothing is bound.
    expect(shared[0]).toBeGreaterThan(0);
    expect(shared).toEqual(new Array(6).fill(shared[0]));
    expect(s.mirror.report().rendered).toBe(false); // the last frame reused: no carrier render, no lookups this frame
    s.mirror.before(s.ctx(f++, { effects: MEDIUM }));
    expect(s.mirror.report().sharedMaterials).toBe(0);
    // and at renderEvery 1 (the full-rate switch), every frame renders
    const d = setup({ renderEvery: 1 });
    let g = await warm(d);
    for (let i = 0; i < 4; i++, g++) { d.mirror.before(d.ctx(g)); d.mirror.after(); }
    expect(d.r.renders).toHaveLength(4);
  });

  it('a mirror built with no levers (shipped High) renders on alternate frames; full rate renders every frame', async () => {
    expect(WATER_MIRROR_LEVERS.renderEvery).toBe(2);
    const s = setup({ shipped: true });
    expect(s.mirror.levers.renderEvery).toBe(2);
    let f = await warm(s);
    const rendered: boolean[] = [];
    const step = (): void => { const n = s.r.renders.length; s.mirror.before(s.ctx(f++)); rendered.push(s.r.renders.length > n); s.mirror.after(); };
    for (let i = 0; i < 4; i++) step();
    s.mirror.levers.renderEvery = 1; // what waterMirrorFullRate on sets (water/index.ts)
    for (let i = 0; i < 3; i++) step();
    expect(rendered).toEqual([true, false, true, false, true, true, true]);
  });

  it('frees the target 5 s after the mirror turns off', async () => {
    const s = setup();
    let f = await warm(s);
    s.mirror.before(s.ctx(f++));
    expect(s.mirror.allocated).toBe(true);
    s.mirror.before(s.ctx(f++, { effects: MEDIUM }));
    s.tick(WATER_MIRROR_FREE_AFTER_MS - 1);
    s.mirror.before(s.ctx(f++, { effects: MEDIUM }));
    expect(s.mirror.allocated).toBe(true);
    s.tick(1);
    s.mirror.before(s.ctx(f++, { effects: MEDIUM }));
    expect(s.mirror.allocated).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------ the visibility gate

const LAND_T = 0x01, LAKE_T = 0x11;
/** Synthetic terrain in vertex units (24 m): a height and a type per world vertex, cut into blocks as TerrainManager would. */
type VertexFn = (vx: number, vz: number) => number;
function terrainBlock(bx: number, by: number, heightAt: VertexFn, typeAt: VertexFn): GfxTerrainBlock {
  const positions = new Float32Array(81 * 3);
  for (let c = 0; c <= 8; c++) for (let r = 0; r <= 8; r++) {
    const o = (c * 9 + r) * 3;
    positions[o] = c * 24; positions[o + 1] = heightAt(bx * 8 + c, by * 8 + r); positions[o + 2] = r * 24;
  }
  const corners: number[] = [], cells: number[] = [];
  for (let c = 0; c < 8; c++) for (let r = 0; r < 8; r++) {
    const vx = bx * 8 + c, vz = by * 8 + r;
    corners.push(typeAt(vx, vz), typeAt(vx + 1, vz), typeAt(vx + 1, vz + 1), typeAt(vx, vz + 1));
    cells.push(typeAt(vx, vz));
  }
  return { cellTerrainTypes: cells, cellCornerTerrainTypes: corners, geometry: { positions } };
}

/** The camera stands on block (B, B); C is its centre vertex. */
const B = 100, C = B * 8 + 4;
/** A field of radius R around block B with the given terrain, as the live mirror reads it (every block, land too). */
function fieldOf(heightAt: VertexFn, typeAt: VertexFn, R = 4): WaterField {
  const f = new WaterField(fieldSize(R));
  for (let bx = B - R; bx <= B + R; bx++) for (let by = B - R; by <= B + R; by++) f.addBlock(idOf(bx, by), terrainBlock(bx, by, heightAt, typeAt));
  return f;
}
const sourceOf = (f: WaterField): WaterTerrainSource => ({ sampler: () => f, version: () => f.version });

/** A camera at the world point over vertex (C, vz) + `up` metres, looking north (+z) at `alt` degrees, 16:9, 60 degrees tall. */
function northCamera(vz: number, eyeY: number, alt: number): THREE.PerspectiveCamera {
  const c = new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 4000);
  c.position.set(C * 24 + 12, eyeY, vz * 24 + 12);
  const a = (alt * Math.PI) / 180;
  c.lookAt(c.position.x, c.position.y + Math.sin(a), c.position.z + Math.cos(a));
  c.updateMatrixWorld(true);
  return c;
}

/**
 * The three measured cases, rebuilt synthetically (the offline dat scan: holtburg-noon 0.27% of the screen visible,
 * holtburg-river-noon 15.0%, coast-noon 29.3%):
 *  - hilltop: a 94 m plateau, a 104 m ridge 96-144 m ahead, then a 28 m river 192-312 m ahead, seen from 96.3 m;
 *  - river: a 31 m bank, the same 28 m river 48-144 m ahead, seen from 33.8 m;
 *  - coast: a 1 m shore, open 0 m sea from 24 m ahead, seen from 3.3 m.
 */
const SCENES = {
  hilltop: {
    heightAt: (_x: number, vz: number) => (vz <= C + 3 ? 94 : vz <= C + 5 ? 104 : vz <= C + 7 ? 60 : vz <= C + 13 ? 28 : 40),
    typeAt: (_x: number, vz: number) => (vz >= C + 8 && vz <= C + 13 ? LAKE_T : LAND_T),
    camera: () => northCamera(C, 96.3, -5),
  },
  river: {
    heightAt: (_x: number, vz: number) => (vz >= C + 2 && vz <= C + 6 ? 28 : 31),
    typeAt: (_x: number, vz: number) => (vz >= C + 2 && vz <= C + 6 ? LAKE_T : LAND_T),
    camera: () => northCamera(C, 33.8, -4),
  },
  coast: {
    heightAt: (_x: number, vz: number) => (vz <= C ? 1 : 0),
    typeAt: (_x: number, vz: number) => (vz <= C ? LAND_T : LAKE_T),
    camera: () => northCamera(C - 1, 3.3, 0),
  },
  // A one-cell diagonal river at a grazing angle: its block boxes (each a whole block, the river crossing it corner to
  // corner) cover up to 44% of the screen while the water itself is 1.2-2.7% (a 4096-sample estimate). Rebuilt from the
  // offline holtburg-river-night case (water 2.2% inside boxes of 53%), where 48 samples read 1/48 or 0/48.
  thinRiver: {
    heightAt: () => 28,
    typeAt: (vx: number, vz: number) => (vz - C >= 1 && Math.abs((vx - C) - (vz - C - 3)) < 1 ? LAKE_T : LAND_T),
    camera: () => thinRiverCamera(0),
  },
  pond: { // a 48 m pond 150-200 m out across flat land, seen from 2.3 m: it scores for H, but it is a sliver on screen
    heightAt: () => 10,
    typeAt: (vx: number, vz: number) => (vx >= C && vx <= C + 2 && vz >= C + 6 && vz <= C + 8 ? LAKE_T : LAND_T),
    camera: () => northCamera(C, 12.3, 0),
  },
} as const;

/** The thinRiver view: 5.8 m over the 28 m water, 30 degrees east of north, 8 degrees down, 1568 x 775, 45 degrees tall; `side` metres to the right. */
function thinRiverCamera(side: number): THREE.PerspectiveCamera {
  const c = new THREE.PerspectiveCamera(45, 1568 / 775, 0.5, 4000);
  const a = (30 * Math.PI) / 180, b = (-8 * Math.PI) / 180;
  c.position.set(C * 24 + 12 + side * Math.cos(a), 33.8, C * 24 + 12 - side * Math.sin(a));
  c.lookAt(c.position.x + Math.sin(a) * Math.cos(b), c.position.y + Math.sin(b), c.position.z + Math.cos(a) * Math.cos(b));
  c.updateMatrixWorld(true);
  return c;
}

function gateSetup(scene: keyof typeof SCENES, o: { R?: number; realClock?: boolean } = {}) {
  const sc = SCENES[scene];
  const field = fieldOf(sc.heightAt, sc.typeAt, o.R);
  const s = setup({ summariesFn: () => field.summaries(), terrain: sourceOf(field), realClock: o.realClock });
  const camera = sc.camera();
  return { ...s, field, camera, at: (f: number, over: { camera?: THREE.Camera } = {}) => s.ctx(f, { camera: over.camera ?? camera }) };
}

describe('water mirror: the visibility gate', () => {
  it('the hilltop with the river hidden behind a ridge is skipped as occluded: nothing rendered, no carrier work', async () => {
    const s = gateSetup('hilltop');
    for (let f = 1; f <= 4; f++) { s.mirror.before(s.at(f)); s.mirror.after(); }
    await flush();
    const rep = s.mirror.report();
    expect([rep.reason, rep.rendered, rep.H]).toEqual(['occluded', false, 28]);
    expect(rep.projectedFraction).toBeGreaterThan(WATER_MIRROR_VISIBLE_ON); // enough water on screen if nothing hid it...
    expect(rep.visibleFraction).toBeLessThan(WATER_MIRROR_VISIBLE_OFF); // ...but the ridge hides it
    // No carrier work at all: no render, no compile, no proxy, no target, the uniforms off.
    expect([s.r.renders.length, s.r.compiles.length, s.mirror.proxyList.length, s.mirror.allocated]).toEqual([0, 0, 0, false]);
    expect([s.uniforms.mirrorOn.value, s.uniforms.mirror.value]).toEqual([0, s.mirror.dummy]);
  });

  for (const scene of ['river', 'coast'] as const) {
    it(`the ${scene} scene renders the mirror`, async () => {
      const s = gateSetup(scene);
      let f = 1;
      s.mirror.before(s.at(f++)); s.mirror.after();
      for (const c of s.r.compiles) c.resolve();
      await flush();
      s.mirror.before(s.at(f++));
      const rep = s.mirror.report();
      expect([rep.reason, rep.rendered]).toEqual(['rendered', true]);
      expect(rep.visibleFraction).toBeGreaterThan(5 * WATER_MIRROR_VISIBLE_ON);
      expect(s.uniforms.mirrorOn.value).toBe(1);
    });
  }

  it('a thin river inside large block boxes stays on along a sideways walk, where 48 samples alone would toggle', () => {
    const sc = SCENES.thinRiver;
    const field = fieldOf(sc.heightAt, sc.typeAt);
    const table = new WaterEntryTable().load(field.summaries());
    const est = new WaterVisibilityEstimator(), truth = new WaterVisibilityEstimator({ samples: 4096 });
    const o = { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 };
    const pv = new THREE.Matrix4();
    const gate = () => { let on: boolean | null = null, toggles = 0; return (v: number) => { const n = v >= (on === false || on === null ? WATER_MIRROR_VISIBLE_ON : WATER_MIRROR_VISIBLE_OFF); if (on !== null && n !== on) toggles++; on = n; return toggles; }; };
    const base = gate(), refined = gate(), real = gate();
    let tb = 0, tr = 0, tt = 0, maxBoxes = 0, minTruth = 1, maxTruth = 0, toppedUp = 0;
    for (let k = 0; k <= 80; k++) { // 20 m in 0.25 m steps (the gate's re-evaluation distance)
      const cam = thinRiverCamera((k - 40) * 0.25);
      pv.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      truth.estimate(table, 28, pv, cam.position, field, o);
      tt = real(o.visible); minTruth = Math.min(minTruth, o.visible); maxTruth = Math.max(maxTruth, o.visible);
      est.estimate(table, 28, pv, cam.position, field, o, 2 * WATER_MIRROR_VISIBLE_ON);
      tb = base(o.visible);
      if (o.clear > 0) maxBoxes = Math.max(maxBoxes, (o.visible / o.clear) * o.samples);
      est.estimate(table, 28, pv, cam.position, field, o, 2 * WATER_MIRROR_VISIBLE_ON, WATER_MIRROR_REFINE);
      tr = refined(o.visible);
      if (o.samples > WATER_VIS_SAMPLES) toppedUp++;
      expect(o.samples).toBeLessThanOrEqual(WATER_VIS_MAX_SAMPLES);
      // Accuracy without the early stop: the refined estimate is within 1.5% of the screen of the 4096-sample one.
      truth.estimate(table, 28, pv, cam.position, field, o);
      const t = o.visible;
      est.estimate(table, 28, pv, cam.position, field, o, undefined, WATER_MIRROR_REFINE);
      expect(Math.abs(o.visible - t), `k ${k}`).toBeLessThanOrEqual(0.015);
    }
    // The fixture is what it claims: thin water (1-3% of the screen, always over the on threshold) in boxes over 40%.
    expect(maxBoxes).toBeGreaterThan(0.4);
    expect([minTruth > WATER_MIRROR_VISIBLE_ON, maxTruth < 0.03]).toEqual([true, true]);
    expect(tt).toBe(0); // truly on the whole way
    expect(tb).toBeGreaterThan(1); // 48 samples alone flip the gate
    expect(tr).toBe(0); // the top-up keeps it on
    expect(toppedUp).toBeGreaterThan(0);
  });

  it('through the mirror: the thin-river walk keeps the gate on at every step (the mirror passes WATER_MIRROR_REFINE)', async () => {
    const s = gateSetup('thinRiver');
    let f = 1;
    s.mirror.before(s.at(f++)); s.mirror.after();
    for (const c of s.r.compiles) c.resolve();
    await flush();
    const off: number[] = [];
    for (let k = 0; k <= 80; k++) {
      s.mirror.before(s.at(f++, { camera: thinRiverCamera((k - 40) * 0.25) })); s.mirror.after();
      if (/too-little|occluded/.test(s.mirror.report().reason)) off.push(k);
    }
    expect(off).toEqual([]);
  });

  it('the early stop stays on during the top-up: an estimate that reaches 2 x on mid-top-up ends short of what it asked for', () => {
    const sc = SCENES.thinRiver;
    const field = fieldOf(sc.heightAt, sc.typeAt);
    const table = new WaterEntryTable().load(field.summaries());
    const est = new WaterVisibilityEstimator(), full = new WaterVisibilityEstimator();
    const o = { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 }, f = { ...o };
    const pv = new THREE.Matrix4();
    const below = WATER_MIRROR_REFINE.below;
    let stoppedShort = 0;
    for (let k = 0; k <= 80; k++) {
      const cam = thinRiverCamera((k - 40) * 0.25);
      pv.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      // The top-up's own target for this view: the no-early-stop run's sample count.
      full.estimate(table, 28, pv, cam.position, field, f, undefined, WATER_MIRROR_REFINE);
      est.estimate(table, 28, pv, cam.position, field, o, below, WATER_MIRROR_REFINE);
      if (o.samples > WATER_VIS_SAMPLES && o.samples < f.samples) {
        expect(o.visible, `k ${k}`).toBeGreaterThanOrEqual(below);
        stoppedShort++;
      }
    }
    expect(stoppedShort).toBeGreaterThan(0);
  });

  it('the top-up is judged on the VISIBLE share: a lake mostly hidden behind a wall (projected far over 2 x on) is topped up', () => {
    // Water from 48 m out at 0 m, a 68 m wall 24 m before it, seen from 8 m looking 10 degrees down (offline: projected
    // 26%, visible 0.6%). A top-up judged on the water share (projected) would never run here.
    const S0 = 2;
    const field = fieldOf((_x, vz) => (vz >= C + S0 ? 0 : vz === C + S0 - 1 ? 68 : 2), (_x, vz) => (vz >= C + S0 ? LAKE_T : LAND_T), 8);
    const table = new WaterEntryTable().load(field.summaries());
    const cam = new THREE.PerspectiveCamera(45, 1568 / 775, 0.5, 4000);
    cam.position.set(C * 24 + 12, 8, C * 24 + 12);
    const b = (-10 * Math.PI) / 180;
    cam.lookAt(cam.position.x, cam.position.y + Math.sin(b), cam.position.z + Math.cos(b)); cam.updateMatrixWorld(true);
    const pv = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    const o = { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 };
    new WaterVisibilityEstimator().estimate(table, 0, pv, cam.position, field, o, 2 * WATER_MIRROR_VISIBLE_ON, WATER_MIRROR_REFINE);
    expect(o.projected).toBeGreaterThan(5 * WATER_MIRROR_REFINE.below);
    expect(o.visible).toBeLessThan(WATER_MIRROR_REFINE.below);
    expect(o.samples).toBeGreaterThan(WATER_VIS_SAMPLES);
  });

  it('worst case: a lake hidden by a wall just before its shore, every sample water and hidden late, forced to the cap', () => {
    // Water 288-384 m out at 0 m behind a 68 m wall 24 m before it, seen from 8 m: every sample lands on water, and its
    // line of sight runs over flat land until the wall, near its end. The refine below is forced so the top-up runs to
    // the cap (the real rule asks for the cap only when the boxes cover 57.6% or more of the screen).
    const S0 = 12;
    const inLake = (vz: number) => vz >= C + S0 && vz < C + S0 + 4;
    const field = fieldOf((_x, vz) => (inLake(vz) ? 0 : vz === C + S0 - 1 ? 68 : 2), (_x, vz) => (inLake(vz) ? LAKE_T : LAND_T), 8);
    const table = new WaterEntryTable().load(field.summaries());
    const cam = new THREE.PerspectiveCamera(45, 1568 / 775, 0.5, 4000);
    cam.position.set(C * 24 + 12, 8, C * 24 + 12);
    const b = (-2 * Math.PI) / 180;
    cam.lookAt(cam.position.x, cam.position.y + Math.sin(b), cam.position.z + Math.cos(b)); cam.updateMatrixWorld(true);
    const pv = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    const est = new WaterVisibilityEstimator();
    const o = { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 };
    const forced = { below: 1, perSample: 1e-6 };
    est.estimate(table, 0, pv, cam.position, field, o, 2 * WATER_MIRROR_VISIBLE_ON, forced);
    expect([o.samples, o.water, o.clear]).toEqual([WATER_VIS_MAX_SAMPLES, WATER_VIS_MAX_SAMPLES, 0]);
    for (let i = 0; i < 500; i++) est.estimate(table, 0, pv, cam.position, field, o, 2 * WATER_MIRROR_VISIBLE_ON, forced); // warm-up
    const rounds: number[] = [];
    for (let r = 0; r < 3; r++) {
      const ts: number[] = [];
      for (let i = 0; i < 1000; i++) { const t0 = performance.now(); est.estimate(table, 0, pv, cam.position, field, o, 2 * WATER_MIRROR_VISIBLE_ON, forced); ts.push(performance.now() - t0); }
      ts.sort((x, y) => x - y);
      rounds.push(ts[500]);
    }
    const best = Math.min(...rounds);
    // eslint-disable-next-line no-console
    console.log(`water mirror gate, worst case (hidden lake, ${WATER_VIS_MAX_SAMPLES} samples, radius 8): round medians ${rounds.map((m) => m.toFixed(4)).join(' / ')} ms`);
    // Measured 2026-12-03: best round medians 0.21-0.23 ms under vitest; the same fixture under plain tsx reads 0.094 ms
    // (the transform or worker roughly doubles this hot loop). The bound guards the cap, not a budget: an uncapped top-up
    // or a larger cap moves it well past this. The typical borderline view is the 0.05 ms test above.
    expect(best).toBeLessThan(process.env.CI ? 1 : 0.3);
  });

  it('the top-up continues the same sequence and respects its cap', () => {
    const sc = SCENES.thinRiver;
    const field = fieldOf(sc.heightAt, sc.typeAt);
    const table = new WaterEntryTable().load(field.summaries());
    const est = new WaterVisibilityEstimator();
    const o = { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 };
    const pv = new THREE.Matrix4();
    let checked = 0;
    for (let k = 0; k <= 80; k++) {
      const cam = thinRiverCamera((k - 40) * 0.25);
      pv.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      est.estimate(table, 28, pv, cam.position, field, o, undefined, WATER_MIRROR_REFINE);
      const n = o.samples, clear = o.clear;
      if (n <= WATER_VIS_SAMPLES) continue;
      // The first n samples of a plain n-sample run are the same points: identical counts.
      const water = o.water, projected = o.projected, visible = o.visible;
      const plain = new WaterVisibilityEstimator({ samples: n });
      plain.estimate(table, 28, pv, cam.position, field, o);
      expect([o.samples, o.clear, o.water, o.projected, o.visible]).toEqual([n, clear, water, projected, visible]);
      checked++;
    }
    expect(checked).toBeGreaterThan(0);
    // A tiny per-sample resolution asks for far more than the cap: the cap holds.
    const cam = thinRiverCamera(0);
    pv.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    est.estimate(table, 28, pv, cam.position, field, o, undefined, { below: 1, perSample: 1e-6 });
    expect(o.samples).toBe(WATER_VIS_MAX_SAMPLES);
    expect(WATER_VIS_MAX_SAMPLES).toBe(192); // 192 x 0.003 = 57.6% of the screen at full resolution (the real need: about 177)
    expect(WATER_MIRROR_REFINE).toEqual({ below: 2 * WATER_MIRROR_VISIBLE_ON, perSample: WATER_MIRROR_VISIBLE_OFF / 2, minSamples: WATER_VIS_MAX_SAMPLES });
  });

  it('a borderline estimate rests on the cap, not on what one sample is worth: the per-sample rule alone stops short of it', () => {
    // The noise half of the top-up (WaterVisRefine.minSamples): with few samples the count of clear ones varies by about
    // as much as the whole hysteresis band, so the gate followed the noise (far water from the Holtburg hilltop toggled 8
    // times on a slow turn, verify-dreamweave-gfx-water-gate-dats.ts). Every thin-river view under the top-up's bound,
    // with no early stop, takes WATER_VIS_MAX_SAMPLES; the per-sample rule alone asks for fewer at some of them.
    const sc = SCENES.thinRiver;
    const field = fieldOf(sc.heightAt, sc.typeAt);
    const table = new WaterEntryTable().load(field.summaries());
    const est = new WaterVisibilityEstimator();
    const o = { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 };
    const pv = new THREE.Matrix4();
    const resolutionOnly = { below: WATER_MIRROR_REFINE.below, perSample: WATER_MIRROR_REFINE.perSample };
    let borderline = 0, shortOfCap = 0;
    for (let k = 0; k <= 80; k++) {
      const cam = thinRiverCamera((k - 40) * 0.25);
      pv.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      est.estimate(table, 28, pv, cam.position, field, o, undefined, resolutionOnly);
      if (o.samples <= WATER_VIS_SAMPLES) continue; // not topped up: over the bound after the base samples
      borderline++;
      if (o.samples < WATER_VIS_MAX_SAMPLES) shortOfCap++;
      est.estimate(table, 28, pv, cam.position, field, o, undefined, WATER_MIRROR_REFINE);
      expect(o.samples, `k ${k}`).toBe(WATER_VIS_MAX_SAMPLES);
    }
    expect([borderline > 0, shortOfCap > 0]).toEqual([true, true]);
  });

  it('a lone far pond is skipped as too little, even in plain sight', () => {
    const s = gateSetup('pond');
    s.mirror.before(s.at(1));
    const rep = s.mirror.report();
    expect([rep.reason, rep.H]).toEqual(['too-little', 10]);
    expect(rep.projectedFraction).toBeLessThan(WATER_MIRROR_VISIBLE_OFF);
    expect(s.r.renders).toHaveLength(0);
  });

  it('visible never exceeds projected: every scene, every heading, with and without the early stop', () => {
    let checked = 0, shoreline = 0;
    for (const name of Object.keys(SCENES) as (keyof typeof SCENES)[]) {
      const sc = SCENES[name];
      const field = fieldOf(sc.heightAt, sc.typeAt);
      const table = new WaterEntryTable().load(field.summaries());
      for (let az = 0; az < 360; az += 15) {
        const camera = sc.camera();
        camera.rotateY((az * Math.PI) / 180); camera.updateMatrixWorld(true);
        const pv = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        const h = table.score(pv, camera.position, 48)[0]?.height;
        if (h === undefined) continue;
        for (const stop of [undefined, 2 * WATER_MIRROR_VISIBLE_ON]) {
          const e = new WaterVisibilityEstimator().estimate(table, h, pv, camera.position, field, { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 }, stop);
          expect(e.visible, `${name} az ${az}`).toBeLessThanOrEqual(e.projected + 1e-12);
          expect(e.clear).toBeLessThanOrEqual(e.water);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(100);
  });

  it('fuzz: the plane reject and the straddled-plane clip give the old six-plane clip\'s projected share, 3000 views', () => {
    // The pre-50801e2 clip, inlined: every rectangle's four corners to clip space, trivially rejected when all four are
    // outside one plane, else clipped against all six planes (Sutherland-Hodgman); the NDC area / 4 times the fill.
    const oldProjected = (sums: WaterBlockSummary[], h: number, pv: THREE.Matrix4): number => {
      const m = pv.elements;
      let total = 0;
      for (const b of sums) for (const e of b.heights) {
        if (e.cells <= 0 || Math.abs(e.height - h) > 0.011) continue;
        const span = Math.max(1, Math.round((e.max.x - e.min.x) / 24) * Math.round((e.max.z - e.min.z) / 24));
        const fill = Math.min(1, e.cells / span);
        let src: number[][] = [[e.min.x, e.min.z], [e.max.x, e.min.z], [e.max.x, e.max.z], [e.min.x, e.max.z]].map(([x, z]) => [0, 1, 2, 3].map((j) => m[j] * x + m[4 + j] * h + m[8 + j] * z + m[12 + j]));
        let reject = false;
        for (let p = 0; p < 6 && !reject; p++) { const ax = p >> 1, sg = p & 1 ? -1 : 1; if (src.every((c) => c[3] + sg * c[ax] < 0)) reject = true; }
        if (reject) continue;
        for (let p = 0; p < 6; p++) {
          const ax = p >> 1, sg = p & 1 ? -1 : 1, dst: number[][] = [];
          for (let i = 0; i < src.length; i++) {
            const A = src[i], Bv = src[(i + 1) % src.length], fa = A[3] + sg * A[ax], fb = Bv[3] + sg * Bv[ax];
            if (fa >= 0) dst.push(A);
            if ((fa >= 0) !== (fb >= 0)) { const t = fa / (fa - fb); dst.push(A.map((v, c) => v + (Bv[c] - v) * t)); }
          }
          src = dst;
          if (src.length < 3) break;
        }
        if (src.length < 3) continue;
        const ndc = src.map((c) => [c[0] / c[3], c[1] / c[3]]);
        let area = 0;
        for (let i = 0; i < ndc.length; i++) { const j = (i + 1) % ndc.length; area += ndc[i][0] * ndc[j][1] - ndc[j][0] * ndc[i][1]; }
        total += (Math.abs(area) / 2 / 4) * fill;
      }
      return Math.min(1, total);
    };
    // A fixed linear congruential stream (seeded: the same 3000 views every run).
    let seed = 0x2f6b1a37;
    const rnd = (): number => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const sums: WaterBlockSummary[] = [];
    for (let i = 0; i < 48; i++) {
      const x = (rnd() - 0.5) * 1600, z = (rnd() - 0.5) * 1600, w = 24 * (1 + Math.floor(rnd() * 8)), d = 24 * (1 + Math.floor(rnd() * 8));
      sums.push(summary(0, [x, z], [x + w, z + d], 1 + Math.floor(rnd() * (w / 24) * (d / 24)), i + 1));
    }
    sums.push(summary(0, [-96, -96], [96, 96], 64, 99)); // the camera often stands over this one (a sea block under it)
    const est = new WaterVisibilityEstimator();
    let straddling = 0, behind = 0;
    for (let v = 0; v < 3000; v++) {
      const close = v % 3 === 0; // a third of the views from just above the water, over or beside a rectangle
      const camera = new THREE.PerspectiveCamera(35 + rnd() * 75, 0.6 + rnd() * 2, close ? 0.05 + rnd() * 0.5 : 0.1 + rnd() * 2, 500 + rnd() * 4000);
      camera.position.set((rnd() - 0.5) * (close ? 200 : 1800), close ? 0.06 + rnd() * 3 : 0.5 + rnd() * 400, (rnd() - 0.5) * (close ? 200 : 1800));
      const yaw = rnd() * Math.PI * 2, pitch = (rnd() - 0.6) * Math.PI * 0.9;
      camera.lookAt(camera.position.x + Math.sin(yaw) * Math.cos(pitch), camera.position.y + Math.sin(pitch), camera.position.z + Math.cos(yaw) * Math.cos(pitch));
      camera.updateMatrixWorld(true);
      const pv = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      const want = oldProjected(sums, 0, pv);
      const got = est.estimate(sums, 0, pv, camera.position, null, { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 }).projected;
      expect(got, `view ${v}`).toBeCloseTo(want, 9);
      // Coverage: views where some rectangle crosses the near plane, and where some lies wholly behind the camera.
      const m = pv.elements, wAt = (x: number, z: number) => m[3] * x + m[11] * z + m[15], nearAt = (x: number, z: number) => wAt(x, z) + m[2] * x + m[10] * z + m[14];
      const corners = (e: { min: { x: number; z: number }; max: { x: number; z: number } }) => [[e.min.x, e.min.z], [e.max.x, e.min.z], [e.max.x, e.max.z], [e.min.x, e.max.z]];
      if (sums.some((b) => { const n = corners(b.heights[0]).map(([x, z]) => nearAt(x, z)); return n.some((q) => q < 0) && n.some((q) => q >= 0); })) straddling++;
      if (sums.some((b) => corners(b.heights[0]).every(([x, z]) => wAt(x, z) < 0))) behind++;
    }
    expect(straddling).toBeGreaterThan(500);
    expect(behind).toBeGreaterThan(1000);
  });

  it('a bay whose water fills the near half of its block: visible stays under projected where the box estimate reads less', () => {
    // The live coast-noon case in miniature (water-live3: 16.77% projected, 24.18% visible). The block north of the
    // camera holds a triangle of water, widest at the near edge: its box is twice its water, and the water is the part
    // nearest the camera, so it covers far more of the screen than an even spread over the box would.
    const BAY = B + 1, inBay = (vx: number, vz: number): boolean => {
      const col = vx - B * 8, row = vz - BAY * 8; // in the block north of the camera
      return vz >= BAY * 8 && vz <= BAY * 8 + 8 && vx >= B * 8 && vx <= B * 8 + 8 && row <= 8 - Math.abs(col - 4) * 2;
    };
    const field = fieldOf((vx, vz) => (inBay(vx, vz) ? 0 : 1), (vx, vz) => (inBay(vx, vz) ? LAKE_T : LAND_T));
    const camera = northCamera(BAY * 8 - 1, 3.3, -6);
    const pv = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const sums = field.summaries();
    const est = (terrain: WaterField | null) => new WaterVisibilityEstimator().estimate(sums, 0, pv, camera.position, terrain, { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 });
    const boxOnly = est(null), e = est(field);
    expect(e.visible).toBeGreaterThan(boxOnly.projected); // the fixture reproduces the live case: the box estimate is too low here
    expect(e.visible).toBeLessThanOrEqual(e.projected + 1e-12);
    expect(e.samples).toBeGreaterThan(e.water); // samples did land on the dry part of the box
  });

  it('is deterministic: the same view gives the same estimate', () => {
    const a = gateSetup('hilltop'), b = gateSetup('hilltop');
    a.mirror.before(a.at(1)); b.mirror.before(b.at(1));
    expect(a.mirror.report().visibleFraction).toBe(b.mirror.report().visibleFraction);
  });

  it('re-evaluates only when the camera moves or turns past its epsilon, the projection changes, or the field changes', () => {
    const s = gateSetup('river');
    const cam = s.camera;
    const evals = (): number => s.mirror.report().gateEvaluations;
    let f = 1;
    for (let i = 0; i < 10; i++) { s.mirror.before(s.at(f++)); s.mirror.after(); }
    expect(evals()).toBe(1); // a still camera over an unchanged field: one evaluation
    cam.position.z += 0.1; cam.updateMatrixWorld(true);
    s.mirror.before(s.at(f++)); s.mirror.after();
    expect(evals()).toBe(1); // under 0.25 m
    cam.position.z += 0.3; cam.updateMatrixWorld(true);
    s.mirror.before(s.at(f++)); s.mirror.after();
    expect(evals()).toBe(2);
    cam.rotateY(0.5 * Math.PI / 180); cam.updateMatrixWorld(true);
    s.mirror.before(s.at(f++)); s.mirror.after();
    expect(evals()).toBe(3);
    cam.fov = 61; cam.updateProjectionMatrix();
    s.mirror.before(s.at(f++)); s.mirror.after();
    expect(evals()).toBe(4);
    s.field.addBlock(idOf(B + 9, B + 9), terrainBlock(B + 9, B + 9, () => 31, () => LAND_T)); // the field changed
    s.mirror.before(s.at(f++)); s.mirror.after();
    expect(evals()).toBe(5);
    for (let i = 0; i < 5; i++) { s.mirror.before(s.at(f++)); s.mirror.after(); }
    expect(evals()).toBe(5);
  });

  it('hysteresis: on at 1%, off below 0.6%, and no flip-flop between', async () => {
    // One water rectangle ahead of the camera, sized to an exact screen share (no terrain: visible = projected).
    const camera = mainCamera([0, 20, 0], [150, 0, 0]);
    const pv = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const est = new WaterVisibilityEstimator();
    const box = (halfWidth: number): WaterBlockSummary[] => [summary(0, [140, -halfWidth], [164, halfWidth], 1000)];
    const shareOf = (hw: number): number => est.estimate(box(hw), 0, pv, camera.position, null, { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 }).visible;
    const widthFor = (share: number): number => { let lo = 0.01, hi = 400; for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (shareOf(mid) < share) lo = mid; else hi = mid; } return hi; };
    const W = { below: widthFor(0.004), band: widthFor(0.008), bandHi: widthFor(0.0095), above: widthFor(0.015) };
    let current = box(W.band);
    const s = setup({ summariesFn: () => current });
    let f = 1;
    const frame = (hw: number): string => { current = box(hw); s.mirror.before(s.ctx(f++, { camera })); s.mirror.after(); return s.mirror.report().reason; };
    expect(frame(W.band)).toBe('too-little'); // starts off: 0.8% is under the 1% that turns it on
    for (let i = 0; i < 6; i++) expect(frame(i % 2 ? W.band : W.bandHi)).toBe('too-little'); // stays off inside the band
    expect(frame(W.above)).not.toMatch(/too-little|occluded/); // 1.5%: on (compiling on its first frame)
    for (const c of s.r.compiles) c.resolve();
    await flush();
    for (let i = 0; i < 6; i++) expect(frame(i % 2 ? W.band : W.bandHi)).toBe('rendered'); // stays on inside the band
    expect(frame(W.below)).toBe('too-little'); // under 0.6%: off
    expect(frame(W.band)).toBe('too-little'); // and back in the band it stays off
  });

  it('a skipped frame with a still camera costs a compare: no evaluation, no carrier work', () => {
    const s = gateSetup('hilltop', { R: 8, realClock: true });
    let f = 1;
    s.mirror.before(s.at(f++)); s.mirror.after(); // the one evaluation
    const times: number[] = [];
    for (let i = 0; i < 2000; i++) { const t0 = performance.now(); s.mirror.before(s.at(f++)); times.push(performance.now() - t0); s.mirror.after(); }
    const rep = s.mirror.report();
    expect([rep.reason, rep.gateEvaluations, s.r.renders.length, s.mirror.proxyList.length]).toEqual(['occluded', 1, 0, 0]);
    const median = [...times].sort((a, b) => a - b)[times.length >> 1];
    // eslint-disable-next-line no-console
    console.log(`water mirror skipped frame (still camera): median ${median.toFixed(5)} ms for the whole before()`);
    expect(median).toBeLessThan(process.env.CI ? 0.05 : 0.01);
  });

  /**
   * One evaluation's CPU time on open sea (every line of sight clear: the costly case), at radius 8 (the default
   * landscape draw distance) and radius 25 (the maximum, LANDSCAPE_DRAW_DISTANCE_VALUES in world/LandscapeDrawDistance.ts;
   * 51 x 51 blocks). Three rounds of 500 evaluations after a 500-frame warm-up; each round's median, and the best of the
   * three: other work on a shared machine can slow a whole round, never make one faster. Garbage collection (the stub
   * renderer allocates every frame) can land inside any one timing, so medians, not means. Budgets, asserted on the best
   * round (measured about 0.022 ms and 0.061 ms): 0.05 ms at radius 8 and 0.15 ms at radius 25. CI runners are slower
   * and shared, so there they are regression guards only.
   */
  const timeGate = (R: number) => {
    const s = gateSetup('coast', { R, realClock: true });
    const cam = s.camera;
    let f = 1;
    const round = (n: number): { gate: number[]; score: number[] } => {
      const gate: number[] = [], score: number[] = [];
      for (let i = 0; i < n; i++) {
        cam.position.x += f % 2 ? 0.5 : -0.5; // past the epsilon every frame: every frame evaluates
        cam.updateMatrixWorld(true);
        s.mirror.before(s.at(f++)); s.mirror.after();
        const rep = s.mirror.report();
        gate.push(rep.gateMs); score.push(rep.gateScoreMs);
      }
      return { gate: gate.sort((a, b) => a - b), score: score.sort((a, b) => a - b) };
    };
    round(500);
    const rounds = [round(500), round(500), round(500)];
    expect(s.mirror.report().gateEvaluations).toBe(2000);
    const med = (t: number[]): number => t[t.length >> 1];
    const medians = rounds.map((r) => med(r.gate));
    const best = Math.min(...medians);
    const scoreBest = Math.min(...rounds.map((r) => med(r.score)));
    const all = rounds.flatMap((r) => r.gate).sort((a, b) => a - b);
    const p95 = all[Math.floor(all.length * 0.95)];
    // eslint-disable-next-line no-console
    console.log(`water mirror gate, radius ${R}, ${all.length} evaluations: round medians ${medians.map((m) => m.toFixed(4)).join(' / ')} ms (choosing H ${scoreBest.toFixed(4)}, the estimate ${(best - scoreBest).toFixed(4)}), p95 ${p95.toFixed(4)} ms`);
    return best;
  };

  it('timing at radius 8 (the default draw distance, 17 x 17 blocks, open sea): the best round median stays inside 0.05 ms', () => {
    expect(timeGate(8)).toBeLessThan(process.env.CI ? 0.25 : 0.05);
  });

  it('timing at radius 25 (the maximum draw distance, 51 x 51 blocks): the best round median stays inside 0.15 ms', () => {
    expect(timeGate(25)).toBeLessThan(process.env.CI ? 2 : 0.15);
  });

  /** The borderline case: two thin-river positions where the top-up runs (to the cap, 192 samples; no early stop). */
  const timeBorderline = (R: number) => {
    const sc = SCENES.thinRiver;
    const field = fieldOf(sc.heightAt, sc.typeAt, R);
    const s = setup({ summariesFn: () => field.summaries(), terrain: sourceOf(field), realClock: true });
    const cams = [thinRiverCamera(-0.25), thinRiverCamera(-2.25)];
    // Both views are borderline: the estimate tops up past the base samples there (so this times the top-up).
    const table = new WaterEntryTable().load(field.summaries()), est = new WaterVisibilityEstimator(), pv = new THREE.Matrix4();
    const o = { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 };
    for (const c of cams) {
      pv.multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse);
      est.estimate(table, 28, pv, c.position, field, o, 2 * WATER_MIRROR_VISIBLE_ON, WATER_MIRROR_REFINE);
      expect(o.samples).toBeGreaterThan(WATER_VIS_SAMPLES);
    }
    let f = 1;
    const times: number[] = [];
    for (let i = 0; i < 2000; i++) {
      s.mirror.before(s.ctx(f++, { camera: cams[i & 1] })); s.mirror.after();
      if (i >= 500) times.push(s.mirror.report().gateMs);
    }
    times.sort((a, b) => a - b);
    const med = times[times.length >> 1];
    // eslint-disable-next-line no-console
    console.log(`water mirror gate, borderline thin river, radius ${R}: median ${med.toFixed(4)} ms, p95 ${times[Math.floor(times.length * 0.95)].toFixed(4)} ms`);
    return med;
  };

  it('borderline timing at radius 8: the top-up to the 192-sample cap keeps the gate median inside 0.08 ms', () => {
    // 192 samples per borderline evaluation (WATER_MIRROR_REFINE.minSamples) about doubled this case: medians near
    // 0.016 ms with the per-sample rule alone (89 and 101 samples), 0.028-0.055 ms with the cap on a loaded machine,
    // where 0.05 failed 3 of 7 review runs.
    expect(timeBorderline(8)).toBeLessThan(process.env.CI ? 0.25 : 0.08);
  });

  it('borderline timing at radius 25: inside 0.15 ms', () => {
    expect(timeBorderline(25)).toBeLessThan(process.env.CI ? 2 : 0.15);
  });

  it('a new plane earns the on threshold again: the old plane\'s hysteresis does not carry over to a different H', async () => {
    const camera = mainCamera([0, 20, 0], [150, 0, 0]);
    const pv = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const est = new WaterVisibilityEstimator();
    const box = (h: number, hw: number): WaterBlockSummary[] => [summary(h, [140, -hw], [164, hw], 1000)];
    const shareOf = (h: number, hw: number): number => est.estimate(box(h, hw), h, pv, camera.position, null, { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 }).visible;
    const widthFor = (h: number, share: number): number => { let lo = 0.01, hi = 400; for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (shareOf(h, mid) < share) lo = mid; else hi = mid; } return hi; };
    let current = box(0, widthFor(0, 0.015));
    const s = setup({ summariesFn: () => current });
    let f = 1;
    const frame = (): string => { s.mirror.before(s.ctx(f++, { camera })); s.mirror.after(); return s.mirror.report().reason; };
    expect(frame()).not.toMatch(/too-little|occluded/); // 1.5% at H = 0: on
    for (const c of s.r.compiles) c.resolve();
    await flush();
    current = box(0, widthFor(0, 0.008));
    expect(frame()).toBe('rendered'); // 0.8% at the same H: stays on (hysteresis)
    current = box(2, widthFor(2, 0.008)); // the water at H = 0 is gone; 0.8% at H = 2
    expect(frame()).toBe('too-little');
    expect(s.mirror.report().H).toBe(2);
  });

  it('free() starts the gate over: after it, 0.8% is too little even for the same water', async () => {
    const camera = mainCamera([0, 20, 0], [150, 0, 0]);
    const pv = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const est = new WaterVisibilityEstimator();
    const box = (hw: number): WaterBlockSummary[] => [summary(0, [140, -hw], [164, hw], 1000)];
    const shareOf = (hw: number): number => est.estimate(box(hw), 0, pv, camera.position, null, { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 }).visible;
    const widthFor = (share: number): number => { let lo = 0.01, hi = 400; for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (shareOf(mid) < share) lo = mid; else hi = mid; } return hi; };
    let current = box(widthFor(0.015));
    const s = setup({ summariesFn: () => current });
    let f = 1;
    const frame = (): string => { s.mirror.before(s.ctx(f++, { camera })); s.mirror.after(); return s.mirror.report().reason; };
    frame();
    for (const c of s.r.compiles) c.resolve();
    await flush();
    current = box(widthFor(0.008));
    expect(frame()).toBe('rendered');
    s.mirror.free();
    expect(frame()).toBe('too-little');
  });

  it('below uses the live camera height: sinking under H by less than the move epsilon is below at once', () => {
    const s = gateSetup('coast');
    const cam = s.camera;
    cam.position.y = 0.2; cam.updateMatrixWorld(true); // just above the sea (H = 0) and its clearance
    s.mirror.before(s.at(1)); s.mirror.after();
    expect(s.mirror.report().reason).not.toBe('below');
    const evals = s.mirror.report().gateEvaluations;
    cam.position.y = 0.0; cam.updateMatrixWorld(true); // 0.2 m down: under the 0.25 m epsilon, no re-evaluation
    s.mirror.before(s.at(2)); s.mirror.after();
    expect([s.mirror.report().reason, s.mirror.report().gateEvaluations]).toEqual(['below', evals]);
  });

  it('the flat entry table scores exactly as scoreWaterHeights, and the estimator gives the same answer from it', () => {
    const sums: WaterBlockSummary[] = [];
    for (let i = 0; i < 60; i++) {
      // A deterministic scatter of entries at four heights (a fixed irrational stride), some behind the camera.
      const x = ((i * 137.5) % 1800) - 900, z = ((i * 311.7) % 1800) - 300, w = 24 * (1 + (i % 7));
      sums.push(summary(((i * 3) % 4) * 1.5, [x, z], [x + w, z + w * 0.5], 1 + (i % 40), i + 1));
    }
    const table = new WaterEntryTable().load(sums);
    for (const [pos, look] of [[[0, 30, 0], [100, 0, 400]], [[200, 8, -100], [-300, 0, 900]], [[0, 300, 0], [0, 0, 1]]] as [[number, number, number], [number, number, number]][]) {
      const camera = mainCamera(pos, look);
      const pv = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      const frustum = new THREE.Frustum().setFromProjectionMatrix(pv);
      const want = scoreWaterHeights(sums, camera.position, (b) => frustum.intersectsBox(b), 48);
      const got = table.score(pv, camera.position, 48);
      expect(want.length).toBeGreaterThan(1);
      expect(got.map((g) => g.height)).toEqual(want.map((w) => w.height));
      for (let i = 0; i < want.length; i++) expect(got[i].score).toBeCloseTo(want[i].score, 12);
      const est = new WaterVisibilityEstimator(), out = () => ({ projected: 0, visible: 0, samples: 0, water: 0, clear: 0 });
      for (const h of [0, 1.5, 3]) {
        const a = est.estimate(sums, h, pv, camera.position, null, out());
        const b1 = est.estimate(table, h, pv, camera.position, null, out());
        const b2 = est.estimate(table, h, pv, camera.position, null, out()); // from the cache of the entries at H
        expect([b1.projected, b2.projected]).toEqual([a.projected, a.projected]);
      }
    }
    // A reload invalidates the cache of the entries at H.
    const camera = mainCamera([0, 30, 0], [100, 0, 400]);
    const pv = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const est = new WaterVisibilityEstimator();
    const before = est.estimate(table, 0, pv, camera.position, null, { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 }).projected;
    table.load(sums.slice(0, 10));
    const after = est.estimate(table, 0, pv, camera.position, null, { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 }).projected;
    expect(after).toBe(new WaterVisibilityEstimator().estimate(sums.slice(0, 10), 0, pv, camera.position, null, { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 }).projected);
    expect(after).not.toBe(before);
  });
});

