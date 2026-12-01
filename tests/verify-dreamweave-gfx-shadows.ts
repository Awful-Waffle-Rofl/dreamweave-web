/**
 * DreamWeave Enhanced Graphics Phase 4: sun shadows (dreamweave/gfx/shadows/*; gfx-wave-c-plan.md 3.1 and
 * section 6, "Phase 4 unit tests"). Functions are called; no source text is read.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import {
  fitCascade, lightBasis, newCascadeFit, quantizeSunDir, shadowsActive, shadowStrength, sliceSphere,
} from '../packages/renderer/src/dreamweave/gfx/shadows/cascade.js';
import {
  casterClassOf, casterSwitches, CLIP_SHADOW_HOOK, flagCaster, flagScene, meshCasterClass, nearOnlyCasters,
} from '../packages/renderer/src/dreamweave/gfx/shadows/casters.js';
import { ShadowFrame } from '../packages/renderer/src/dreamweave/gfx/shadows/pass.js';
import { createShadowsStep } from '../packages/renderer/src/dreamweave/gfx/shadows/receiver.js';
import { createShadowsPhase, installShadows, SHADOW_CASTER_HOOK } from '../packages/renderer/src/dreamweave/gfx/shadows/index.js';
import {
  SH_FAR_END_M, SH_FAR_EVERY, SH_FAR_MIN_CASTER_RADIUS_M, SH_FREE_AFTER_MS, SH_MIN_CASTER_RADIUS_M, SH_NEAR_SPLIT_M, SH_STRENGTH, SH_SUN_STEP_DEG,
} from '../packages/renderer/src/dreamweave/gfx/shadows/constants.js';
import { NO_EFFECTS, type GfxEffects } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import type { GfxFrameContext } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import { createRetailShaderRegistry } from '../packages/renderer/src/dreamweave/gfx/shaderRegistry.js';
import { installEnhancedGraphics, GFX_DEBUG_TOOLS, type GfxDebugTools } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import type { GfxController, GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { applyRetailLighting, CULL_NONE_DEFINE, setRetailShaderExtension, type RetailLightingKind } from '../packages/renderer/src/models/RetailLighting.js';
import { prepareSurfaceMesh, surfaceMeshHooks } from '../packages/renderer/src/models/MaterialFactory.js';
import { SHADOWS_TABLE } from '../tools/lib/gfx-ab-expect/shadows.ts';
import { resolveExpect } from '../tools/lib/gfx-ab-expect/index.ts';

afterEach(() => { surfaceMeshHooks.prepared = null; casterSwitches.alphaCasters = true; setRetailShaderExtension(null); });

// ---------------------------------------------------------------- cascade math

describe('Phase 4: cascade fit', () => {
  it('the slice sphere holds every corner of the slice, and its radius depends only on fov, aspect and depths', () => {
    for (const [fov, aspect, n, f] of [[90, 2, 0.1, 18], [60, 1.6, 16, 120], [40, 1, 1, 2]] as const) {
      const s = sliceSphere(fov, aspect, n, f);
      const t = Math.tan((fov * Math.PI) / 360);
      for (const z of [n, f]) for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
        const d = Math.hypot(sx * z * t * aspect, sy * z * t, z - s.centerDepth);
        expect(d).toBeLessThanOrEqual(s.radius + 1e-9);
      }
    }
  });

  it('the cascade radius does not change as the camera turns or moves', () => {
    const sphere = sliceSphere(90, 1.8, 0.1, SH_NEAR_SPLIT_M);
    const basis = lightBasis(new THREE.Vector3(0.3, 0.8, 0.2).normalize());
    const cam = new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
    const radii = new Set<number>();
    for (let i = 0; i < 12; i++) {
      cam.position.set(100 + i * 3.7, 20, -40 + i);
      cam.rotation.set(i * 0.1, i * 0.53, 0);
      cam.updateMatrixWorld();
      radii.add(fitCascade(cam.matrixWorld, sphere, basis, 2048, 150, newCascadeFit()).radius);
    }
    expect(radii.size).toBe(1);
  });

  it('the snapped centre moves only in whole texels, and a fixed world point keeps its fractional texel position', () => {
    const size = 2048;
    const sphere = sliceSphere(90, 1.8, 0.1, SH_NEAR_SPLIT_M);
    const basis = lightBasis(new THREE.Vector3(0.4, 0.7, -0.3).normalize());
    const cam = new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
    const world = new THREE.Vector3(43210.123, 12.5, 9876.54);
    const fracs: Array<[number, number]> = [];
    const centres: THREE.Vector3[] = [];
    for (let i = 0; i < 8; i++) {
      cam.position.set(43200 + i * 0.137, 10 + i * 0.05, 9870 - i * 0.311);
      cam.rotation.set(-0.2, i * 0.29, 0);
      cam.updateMatrixWorld();
      const fit = fitCascade(cam.matrixWorld, sphere, basis, size, 150, newCascadeFit());
      centres.push(fit.center.clone());
      // The map's texel coordinate of `world`: (x - (cx - r)) / texel.
      const tx = (world.dot(basis.r) - (fit.center.dot(basis.r) - fit.radius)) / fit.texel;
      const ty = (world.dot(basis.u) - (fit.center.dot(basis.u) - fit.radius)) / fit.texel;
      fracs.push([tx - Math.floor(tx), ty - Math.floor(ty)]);
    }
    const texel = (2 * sphere.radius) / size;
    for (const c of centres) {
      for (const axis of [basis.r, basis.u]) {
        const q = c.dot(axis) / texel;
        expect(Math.abs(q - Math.round(q))).toBeLessThan(1e-6);
      }
    }
    for (const fr of fracs) {
      expect(Math.abs(fr[0] - fracs[0][0])).toBeLessThan(1e-5);
      expect(Math.abs(fr[1] - fracs[0][1])).toBeLessThan(1e-5);
    }
  });

  it('the light basis is orthonormal with z toward the sun and matches Matrix4.lookAt (what three builds the shadow camera with)', () => {
    for (const d of [new THREE.Vector3(0.1, 0.99, 0.05), new THREE.Vector3(0.7, 0.3, -0.6), new THREE.Vector3(0, 1, 0)]) {
      const b = lightBasis(d.clone().normalize());
      expect(b.r.dot(b.u)).toBeCloseTo(0, 12);
      expect(b.z.dot(b.u)).toBeCloseTo(0, 12);
      const m = new THREE.Matrix4().lookAt(b.z, new THREE.Vector3(), b.u);
      const x = new THREE.Vector3().setFromMatrixColumn(m, 0), y = new THREE.Vector3().setFromMatrixColumn(m, 1);
      expect(x.distanceTo(b.r)).toBeLessThan(1e-9);
      expect(y.distanceTo(b.u)).toBeLessThan(1e-9);
    }
  });

  it('the sun is quantized to SH_SUN_STEP_DEG: a sub-step move keeps the key and the direction', () => {
    const a = new THREE.Vector3(), b = new THREE.Vector3();
    const d = new THREE.Vector3(0.3, 0.8, 0.2).normalize();
    const k1 = quantizeSunDir(d, SH_SUN_STEP_DEG, a);
    const d2 = d.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), (SH_SUN_STEP_DEG * Math.PI) / 180 / 10);
    expect(quantizeSunDir(d2, SH_SUN_STEP_DEG, b)).toBe(k1);
    expect(a.distanceTo(b)).toBe(0);
    const d3 = d.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), (SH_SUN_STEP_DEG * Math.PI) / 180 * 3);
    expect(quantizeSunDir(d3, SH_SUN_STEP_DEG, b)).not.toBe(k1);
    expect(a.length()).toBeCloseTo(1, 12);
  });
});

describe('Phase 4: gating and strength (truth table)', () => {
  it('strength: 0 at night, full by day, faded at dusk and with a weak sun', () => {
    expect(shadowStrength(-0.3, 1)).toBe(0);
    expect(shadowStrength(0.02, 1)).toBe(0);
    expect(shadowStrength(0.9, 1)).toBeCloseTo(SH_STRENGTH, 12);
    expect(shadowStrength(0.9, 0.75)).toBeCloseTo(SH_STRENGTH, 12);
    expect(shadowStrength(0.9, 0.375)).toBeCloseTo(SH_STRENGTH / 2, 12);
    expect(shadowStrength(0.9, 0)).toBe(0);
    const dusk = shadowStrength(0.08, 1);
    expect(dusk).toBeGreaterThan(0);
    expect(dusk).toBeLessThan(SH_STRENGTH);
  });

  it('active = effect on, outdoors, strength above 0', () => {
    const rows: Array<[boolean, boolean, number, boolean]> = [
      [true, false, 0.5, true], [false, false, 0.5, false], [true, true, 0.5, false], [true, false, 0, false],
    ];
    for (const [on, sealed, s, want] of rows) expect([on, sealed, s, shadowsActive(on, sealed, s)]).toEqual([on, sealed, s, want]);
  });
});

// ---------------------------------------------------------------- casters

/** A 2 m box: above SH_MIN_CASTER_RADIUS_M (lever 2), so the size rule never decides a fixture by accident. */
const box = (): THREE.BufferGeometry => new THREE.BoxGeometry(2, 2, 2);

function mat(kind: RetailLightingKind | null, st: Partial<THREE.Material> = {}): THREE.Material {
  const m = new THREE.MeshLambertMaterial();
  Object.assign(m, st);
  return kind ? applyRetailLighting(m, kind) : m;
}

describe('Phase 4: the caster rule', () => {
  it('truth table: object and cellobject casters when opaque or a clip-map; never additive, blended, landscape, envcell, sky or unlit', () => {
    const rows: Array<[string, THREE.Material, ReturnType<typeof casterClassOf>]> = [
      ['object opaque', mat('object'), 'opaque'],
      ['cellobject opaque', mat('cellobject'), 'opaque'],
      ['object clip-map', mat('object', { transparent: true, alphaTest: 0.4, depthWrite: true }), 'clip'],
      ['object alpha-blended', mat('object', { transparent: true, depthWrite: false }), null],
      ['object alpha test without depth write', mat('object', { transparent: true, alphaTest: 0.4, depthWrite: false }), null],
      ['object additive', mat('object', { blending: THREE.AdditiveBlending }), null],
      ['object AC_CULL_NONE (particles, portal tunnel)', mat('object', { defines: { [CULL_NONE_DEFINE]: '' } } as Partial<THREE.Material>), null],
      ['landscape', mat('landscape'), null],
      ['envcell', mat('envcell'), null],
      ['sky', mat('sky'), null],
      ['not retail-lit', mat(null), null],
    ];
    for (const [name, m, want] of rows) expect([name, casterClassOf(m)]).toEqual([name, want]);
  });

  it('a multi-material mesh casts only when every material does', () => {
    const g = new THREE.BufferGeometry();
    expect(meshCasterClass(new THREE.Mesh(g, [mat('object'), mat('object', { transparent: true, alphaTest: 0.5, depthWrite: true })]))).toBe('clip');
    expect(meshCasterClass(new THREE.Mesh(g, [mat('object'), mat('object', { transparent: true, depthWrite: false })]))).toBeNull();
  });

  it('flagCaster sets castShadow and DoubleSide shadowSide; clip-maps carry the alpha hook, which honours the switch', () => {
    const opaque = new THREE.Mesh(box(), mat('object'));
    expect(flagCaster(opaque)).toBe('opaque');
    expect(opaque.castShadow).toBe(true);
    expect((opaque.material as THREE.Material).shadowSide).toBe(THREE.DoubleSide);
    expect(Object.prototype.hasOwnProperty.call(opaque, 'onBeforeShadow')).toBe(false);

    const clipMat = mat('object', { transparent: true, alphaTest: 0.4, depthWrite: true });
    const clip = new THREE.Mesh(box(), clipMat);
    expect(flagCaster(clip)).toBe('clip');
    expect(clip.onBeforeShadow).toBe(CLIP_SHADOW_HOOK);
    const depth = new THREE.MeshDepthMaterial();
    const tex = new THREE.Texture();
    depth.alphaTest = 0.4; depth.map = tex;
    clip.onBeforeShadow(null as never, clip as never, null as never, null as never, null as never, depth, null as never);
    expect([depth.alphaTest, depth.map]).toEqual([0.4, tex]); // switch on: leaves shapes
    casterSwitches.alphaCasters = false;
    clip.onBeforeShadow(null as never, clip as never, null as never, null as never, null as never, depth, null as never);
    expect([depth.alphaTest, depth.map]).toEqual([0, null]); // switch off: solid

    const blended = new THREE.Mesh(box(), mat('object', { transparent: true, depthWrite: false }));
    expect(flagCaster(blended)).toBeNull();
    expect(blended.castShadow).toBe(false);
    expect((blended.material as THREE.Material).shadowSide).toBeNull();
  });

  it('lever 2: a caster whose bounding radius (times its scale) is under SH_MIN_CASTER_RADIUS_M never casts', () => {
    expect(SH_MIN_CASTER_RADIUS_M).toBe(0.5);
    const small = new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.4, 0.4), mat('object'));
    expect(flagCaster(small)).toBeNull();
    expect(small.castShadow).toBe(false);
    small.scale.setScalar(3); // the same model scaled up casts
    expect(flagCaster(small)).toBe('opaque');
  });

  it('lever b: a caster between SH_MIN_CASTER_RADIUS_M and SH_FAR_MIN_CASTER_RADIUS_M casts near only; the far pass leaves it out and restores it', () => {
    expect([SH_MIN_CASTER_RADIUS_M, SH_FAR_MIN_CASTER_RADIUS_M]).toEqual([0.5, 1.0]);
    const mid = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat('object')); // radius 0.87
    const big = new THREE.Mesh(box(), mat('object'));
    const scene = new THREE.Scene();
    scene.add(mid, big);
    flagCaster(mid); flagCaster(big);
    expect([mid.castShadow, big.castShadow, nearOnlyCasters.has(mid), nearOnlyCasters.has(big)]).toEqual([true, true, true, false]);
    const r = stubRenderer();
    const seen: Array<[string, boolean, boolean]> = [];
    const render = r.shadowMap.render;
    r.shadowMap.render = (lights, sc, cam) => { seen.push([lights[0]?.name ?? '', mid.castShadow, big.castShadow]); render(lights, sc, cam); };
    const phase = createShadowsPhase();
    runFrame(phase, r, ctxFor(r, 1, { scene }));
    expect(seen.filter((x) => x[0] !== '')).toEqual([['dwShadow.near', true, true], ['dwShadow.far', false, true]]);
    expect(mid.castShadow).toBe(true); // restored after the far pass
    scene.remove(mid);
    for (let f = 2; f <= 5; f++) runFrame(phase, r, ctxFor(r, f, { scene })); // frame 5 is a far frame: it prunes the detached mesh
    expect(nearOnlyCasters.has(mid)).toBe(false);
  });

  it('flagScene flags every mesh under the root once', () => {
    const root = new THREE.Group();
    const a = new THREE.Mesh(box(), mat('object'));
    const b = new THREE.Mesh(box(), mat('landscape'));
    const c = new THREE.InstancedMesh(box(), mat('object'), 4);
    root.add(a, b); a.add(c);
    expect(flagScene(root)).toBe(2);
    expect([a.castShadow, b.castShadow, c.castShadow]).toEqual([true, false, true]);
  });

  it('the hook runs through prepareSurfaceMesh (all four mesh factories) once set', () => {
    const m = new THREE.Mesh(box(), mat('object'));
    prepareSurfaceMesh(m);
    expect(m.castShadow).toBe(false);
    surfaceMeshHooks.prepared = SHADOW_CASTER_HOOK;
    prepareSurfaceMesh(m);
    expect(m.castShadow).toBe(true);
  });
});

// ---------------------------------------------------------------- the pass

interface StubRenderer {
  shadowMap: { enabled: boolean; type: THREE.ShadowMapType; render(lights: THREE.Light[], scene: THREE.Scene, camera: THREE.Camera): void };
  info: { render: { calls: number; triangles: number } };
  autoClear: boolean;
  target: THREE.WebGLRenderTarget | null;
  clear: THREE.Color; alpha: number;
  log: string[];
  shadowCalls: Array<{ lights: string[]; enabled: boolean }>;
  typeWrites: number;
  getRenderTarget(): THREE.WebGLRenderTarget | null;
  setRenderTarget(t: THREE.WebGLRenderTarget | null): void;
  render(scene: THREE.Scene, camera: THREE.Camera): void;
  getClearColor(c: THREE.Color): THREE.Color;
  getClearAlpha(): number;
  setClearColor(c: THREE.Color, a: number): void;
}

/**
 * Mimics three: every render() runs the shadow call (a no-op while disabled), then the scene's onAfterRender;
 * the shadow call sets white clear colour and leaves it, allocates a map, and counts one call per caster.
 */
function stubRenderer(): StubRenderer {
  let type: THREE.ShadowMapType = THREE.PCFShadowMap;
  const r: StubRenderer = {
    shadowMap: {
      enabled: false,
      get type() { return type; },
      set type(v) { type = v; r.typeWrites++; },
      render(lights, scene) {
        if (!r.shadowMap.enabled) return;
        if (lights.length === 0) return; // three: WebGLShadowMap.render returns at once with no lights
        r.shadowCalls.push({ lights: lights.map((l) => l.name), enabled: r.shadowMap.enabled });
        r.clear.setRGB(1, 1, 1); r.alpha = 1;
        for (const l of lights as THREE.DirectionalLight[]) {
          const s = l.shadow;
          if (!s.map) { s.map = new THREE.WebGLRenderTarget(s.mapSize.x, s.mapSize.y); s.map.depthTexture = new THREE.DepthTexture(s.mapSize.x, s.mapSize.y); }
          s.updateMatrices(l);
          let casters = 0;
          scene.traverse((o) => { if ((o as THREE.Mesh).isMesh && o.castShadow) casters++; });
          r.info.render.calls += casters; r.info.render.triangles += casters * 2;
        }
      },
    } as StubRenderer['shadowMap'],
    info: { render: { calls: 0, triangles: 0 } },
    autoClear: true, target: null, clear: new THREE.Color(0.2, 0.3, 0.4), alpha: 0.5, log: [], shadowCalls: [], typeWrites: 0,
    getRenderTarget() { return r.target; },
    setRenderTarget(t) { r.target = t; },
    render(scene, camera) {
      r.log.push(scene.name || 'world');
      r.shadowMap.render([], scene, camera);
      (scene.onAfterRender as (...a: unknown[]) => void)(r, scene, camera, r.target);
    },
    getClearColor(c) { return c.copy(r.clear); },
    getClearAlpha() { return r.alpha; },
    setClearColor(c, a) { r.clear.copy(c); r.alpha = a; },
  };
  return r;
}

function sun(y: number, intensity = 1): THREE.DirectionalLight {
  const s = new THREE.DirectionalLight(0xffffff, intensity);
  s.position.set(Math.sqrt(1 - y * y) * 200, y * 200, 0);
  return s;
}

function env(over: Partial<GfxWorldEnv> = {}, sunLight: THREE.DirectionalLight | null = sun(0.8)): GfxWorldEnv {
  return { ...NULL_ENV, sun: () => sunLight, ...over };
}

const SHADOWS_ON: GfxEffects = { ...NO_EFFECTS, shadows: true };

function worldScene(): THREE.Scene {
  const s = new THREE.Scene();
  const caster = new THREE.Mesh(box(), mat('object'));
  flagCaster(caster);
  s.add(caster);
  return s;
}

function ctxFor(r: StubRenderer, frame: number, o: { effects?: GfxEffects; env?: GfxWorldEnv; scene?: THREE.Scene; camera?: THREE.Camera } = {}): GfxFrameContext {
  const camera = o.camera ?? new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
  return { renderer: r as never, scene: o.scene ?? worldScene(), camera, effects: o.effects ?? SHADOWS_ON, env: o.env ?? env(), frame };
}

/** One Enhanced frame as GfxPipeline runs it: before, then a draw that calls render() three times (the indoor view), then after. */
function runFrame(phase: ReturnType<typeof createShadowsPhase>, r: StubRenderer, ctx: GfxFrameContext): { onDuringDraw: number[] } {
  const onDuringDraw: number[] = [];
  phase.before(ctx);
  for (let i = 0; i < 3; i++) { r.render(ctx.scene, ctx.camera); onDuringDraw.push(phase.frame.uniforms.dwShOn.value); }
  phase.after();
  return { onDuringDraw };
}

describe('Phase 4: the pass with a stub renderer (draw calls render() three times)', () => {
  it('the caster renderer runs once per frame, enabled is false again afterwards, type is never written, clear colour, alpha, target and autoClear are restored', () => {
    const r = stubRenderer();
    const phase = createShadowsPhase();
    const prevTarget = new THREE.WebGLRenderTarget(4, 4);
    r.target = prevTarget;
    const camera = new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
    const scene = worldScene();
    const { onDuringDraw } = runFrame(phase, r, ctxFor(r, 1, { camera, scene }));
    expect(phase.frame.passes).toBe(1);
    expect(r.shadowCalls.map((c) => c.lights)).toEqual([['dwShadow.near'], ['dwShadow.far']]); // first frame: both cascades
    expect(r.shadowMap.enabled).toBe(false);
    expect(r.typeWrites).toBe(0);
    expect([r.clear.getHex(), r.alpha]).toEqual([new THREE.Color(0.2, 0.3, 0.4).getHex(), 0.5]);
    expect(r.target).toBe(prevTarget);
    expect(r.autoClear).toBe(true);
    expect(onDuringDraw).toEqual([1, 1, 1]); // the receiver is on during the world draw
    expect(phase.frame.uniforms.dwShOn.value).toBe(0); // and off after it (after zeroes dwShOn)
    expect(phase.frame.uniforms.dwShMap0.value).toBeInstanceOf(THREE.DepthTexture);
    expect(phase.frame.uniforms.dwShMap0.value).not.toBe(phase.frame.placeholder);
    expect(phase.frame.uniforms.dwShStrength.value).toBeGreaterThan(0);
    const rep = phase.frame.report();
    expect([rep.near.calls, rep.near.triangles, rep.far.calls]).toEqual([1, 2, 1]);
  });

  it('cadence: the near cascade every frame, the far one every other frame (farEvery 2), keeping the matrix it was rendered with', () => {
    const r = stubRenderer();
    const phase = createShadowsPhase({ farEvery: 2 });
    const camera = new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
    const scene = worldScene();
    const lights: string[][] = [];
    let storedFar = new THREE.Matrix4();
    for (let f = 1; f <= 5; f++) {
      camera.position.set(f * 3, 0, 0); // move enough that the fit changes every frame
      r.shadowCalls.length = 0;
      runFrame(phase, r, ctxFor(r, f, { camera, scene }));
      lights.push(r.shadowCalls.flatMap((c) => c.lights));
      const far = phase.frame.cascades.far.stored;
      if (f % 2 === 0) expect(far.equals(storedFar)).toBe(true); // not re-rendered: same stored matrix
      storedFar = far.clone();
      // The uniform is the stored matrix times this frame's camera.matrixWorld.
      expect(phase.frame.uniforms.dwShMat.value[1].equals(new THREE.Matrix4().multiplyMatrices(far, camera.matrixWorld))).toBe(true);
    }
    expect(lights).toEqual([
      ['dwShadow.near', 'dwShadow.far'], ['dwShadow.near'], ['dwShadow.near', 'dwShadow.far'], ['dwShadow.near'], ['dwShadow.near', 'dwShadow.far'],
    ]);
  });

  it('the default far cadence is SH_FAR_EVERY (S1 lever 1 and tuning lever a: every 4th frame)', () => {
    expect(SH_FAR_EVERY).toBe(4);
    const r = stubRenderer();
    const phase = createShadowsPhase();
    const camera = new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
    const scene = worldScene();
    const far: boolean[] = [];
    for (let f = 1; f <= 7; f++) {
      r.shadowCalls.length = 0;
      runFrame(phase, r, ctxFor(r, f, { camera, scene }));
      far.push(r.shadowCalls.some((c) => c.lights.includes('dwShadow.far')));
    }
    expect(far).toEqual([true, false, false, false, true, false, false]);
  });

  it('a sun-step change renders the far cascade at once', () => {
    const r = stubRenderer();
    const phase = createShadowsPhase();
    const s = sun(0.8);
    const e = env({}, s);
    const scene = worldScene();
    const camera = new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
    runFrame(phase, r, ctxFor(r, 1, { env: e, scene, camera }));
    s.position.set(150, 120, 30); // a different step
    r.shadowCalls.length = 0;
    runFrame(phase, r, ctxFor(r, 2, { env: e, scene, camera }));
    expect(r.shadowCalls.flatMap((c) => c.lights)).toEqual(['dwShadow.near', 'dwShadow.far']);
  });

  it('no map is rendered while sealed, at strength 0 (night), with the effect off, or with no sun; the receiver stays off', () => {
    const cases: Array<[string, Partial<Parameters<typeof ctxFor>[2]>]> = [
      ['sealed', { env: env({ sealedInterior: () => true }) }],
      ['night', { env: env({}, sun(-0.4)) }],
      ['dusk below the fade', { env: env({}, sun(0.01)) }],
      ['effect off', { effects: { ...NO_EFFECTS, lights: true } }],
      ['no sun', { env: env({}, null) }],
    ];
    for (const [name, over] of cases) {
      const r = stubRenderer();
      const phase = createShadowsPhase();
      const { onDuringDraw } = runFrame(phase, r, ctxFor(r, 1, over));
      expect([name, r.shadowCalls.length, phase.frame.passes, onDuringDraw]).toEqual([name, 0, 0, [0, 0, 0]]);
      expect([name, phase.frame.allocated]).toEqual([name, false]);
    }
  });

  it('a throwing caster render leaves the receiver off and the renderer state restored', () => {
    const r = stubRenderer();
    r.shadowMap.render = () => { throw new Error('boom'); };
    const phase = createShadowsPhase();
    expect(() => phase.before(ctxFor(r, 1))).toThrow('boom');
    expect(phase.frame.uniforms.dwShOn.value).toBe(0);
    expect(r.shadowMap.enabled).toBe(false);
    expect([r.clear.getHex(), r.alpha, r.autoClear, r.target]).toEqual([new THREE.Color(0.2, 0.3, 0.4).getHex(), 0.5, true, null]);
  });

  it('maps are freed SH_FREE_AFTER_MS after the effect turns off, leaving the placeholder bound; at Classic at once', () => {
    let t = 0;
    const r = stubRenderer();
    const phase = createShadowsPhase({ now: () => t });
    const scene = worldScene();
    runFrame(phase, r, ctxFor(r, 1, { scene }));
    expect(phase.frame.allocated).toBe(true);
    const off = { ...NO_EFFECTS, lights: true };
    phase.effects(off);
    runFrame(phase, r, ctxFor(r, 2, { scene, effects: off }));
    t = SH_FREE_AFTER_MS - 1;
    runFrame(phase, r, ctxFor(r, 3, { scene, effects: off }));
    expect(phase.frame.allocated).toBe(true); // a shed flipping back within the debounce keeps them
    t = SH_FREE_AFTER_MS;
    runFrame(phase, r, ctxFor(r, 4, { scene, effects: off }));
    expect(phase.frame.allocated).toBe(false);
    expect(phase.frame.uniforms.dwShMap0.value).toBe(phase.frame.placeholder);
    expect(phase.frame.uniforms.dwShMap1.value).toBe(phase.frame.placeholder);
    // Back on: allocates and renders again; then Classic frees at once.
    phase.effects(SHADOWS_ON);
    runFrame(phase, r, ctxFor(r, 5, { scene }));
    expect(phase.frame.allocated).toBe(true);
    phase.effects(NO_EFFECTS);
    expect(phase.frame.allocated).toBe(false);
    expect(phase.frame.uniforms.dwShMap0.value).toBe(phase.frame.placeholder);
  });

  it('the placeholder is a 1x1 compare-mode depth texture that three will upload (version above 0)', () => {
    const f = new ShadowFrame();
    expect([f.placeholder.image.width, f.placeholder.image.height, f.placeholder.compareFunction]).toEqual([1, 1, THREE.LessEqualCompare]);
    // three's setTexture2D uploads only when version > 0: at 0 the sampler binds nothing and every receiver draw fails on the GPU.
    expect(f.placeholder.version).toBeGreaterThan(0);
    expect(f.uniforms.dwShMap0.value).toBe(f.placeholder);
  });

  it('the cascades are fitted to the documented split and far end', () => {
    const r = stubRenderer();
    const phase = createShadowsPhase();
    const camera = new THREE.PerspectiveCamera(90, 1.8, 0.1, 4000);
    runFrame(phase, r, ctxFor(r, 1, { camera }));
    expect(phase.frame.cascades.near.fit.radius).toBeCloseTo(sliceSphere(90, 1.8, 0.1, SH_NEAR_SPLIT_M).radius, 9);
    expect(phase.frame.uniforms.dwShSplit.value.toArray()).toEqual([SH_NEAR_SPLIT_M, 2, SH_FAR_END_M]);
  });
});

describe('Phase 4: caster hook lifetime', () => {
  it('shadows on sets the hook and traverses the scene once on the next frame; Classic clears it; a shed (effects without shadows) keeps it', () => {
    const r = stubRenderer();
    const phase = createShadowsPhase();
    const scene = new THREE.Scene();
    const early = new THREE.Mesh(box(), mat('object'));
    scene.add(early);
    phase.effects(SHADOWS_ON);
    expect(surfaceMeshHooks.prepared).toBe(SHADOW_CASTER_HOOK);
    runFrame(phase, r, ctxFor(r, 1, { scene }));
    runFrame(phase, r, ctxFor(r, 2, { scene }));
    expect(phase.casters.traversals).toBe(1);
    expect(early.castShadow).toBe(true);
    phase.effects({ ...presetEffects('medium') }); // a shed to Medium
    expect(surfaceMeshHooks.prepared).toBe(SHADOW_CASTER_HOOK);
    phase.effects(SHADOWS_ON);
    runFrame(phase, r, ctxFor(r, 3, { scene }));
    expect(phase.casters.traversals).toBe(1); // no second traversal on restore
    phase.effects(NO_EFFECTS);
    expect(surfaceMeshHooks.prepared).toBeNull();
    phase.effects(SHADOWS_ON);
    runFrame(phase, r, ctxFor(r, 4, { scene }));
    expect(phase.casters.traversals).toBe(2);
  });
});

// ---------------------------------------------------------------- the receiver

function fixedController(effects: GfxEffects): GfxController {
  const state = { chosen: 'high', active: 'high', effects, chosenEffects: effects } as GfxState;
  return { get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false };
}

function compileKind(kind: RetailLightingKind) {
  const m = applyRetailLighting(new THREE.MeshLambertMaterial(), kind);
  const shader = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: THREE.ShaderLib.lambert.vertexShader, fragmentShader: THREE.ShaderLib.lambert.fragmentShader };
  m.onBeforeCompile(shader as never, null as never);
  return shader;
}

describe('Phase 4: the receiver step', () => {
  it('compiles only into landscape and object kinds, and only when the chosen preset has shadows', () => {
    const f = new ShadowFrame();
    const step = createShadowsStep(f.uniforms, () => true);
    expect([step.id, step.kinds, step.compile, step.usesDirect]).toEqual(['shadows', ['landscape', 'object'], { effect: 'shadows' }, true]);
    const reg = createRetailShaderRegistry();
    reg.add(step);
    reg.setCompiled(presetEffects('medium'));
    expect(reg.compiledIds).toEqual([]);
    reg.setCompiled(presetEffects('high'));
    expect(reg.compiledIds).toEqual(['shadows']);
    setRetailShaderExtension(reg.extension(), reg.cacheKey());
    for (const kind of ['landscape', 'object', 'envcell', 'cellobject'] as const) {
      const s = compileKind(kind);
      const has = 'dwShOn' in s.uniforms;
      expect([kind, has, s.fragmentShader.includes('dwShadow *=')]).toEqual([kind, kind === 'landscape' || kind === 'object', kind === 'landscape' || kind === 'object']);
    }
  });

  it('needsDirect follows the frame gate: on at noon, off sealed (the scaffold then takes the retail line)', () => {
    const f = new ShadowFrame();
    const step = createShadowsStep(f.uniforms, (ctx) => f.gate(ctx));
    const reg = createRetailShaderRegistry();
    reg.add(step);
    reg.setCompiled(presetEffects('high'));
    const r = stubRenderer();
    reg.updateScaffold(ctxFor(r, 1));
    expect([reg.scaffold.dwRawLight.value, reg.scaffold.dwDirectOn.value]).toEqual([1, 1]);
    reg.updateScaffold(ctxFor(r, 2, { env: env({ sealedInterior: () => true }) }));
    expect([reg.scaffold.dwRawLight.value, reg.scaffold.dwDirectOn.value]).toEqual([0, 0]);
  });

  it('install: the step, the frame hook, the switch and the report are registered; info().shadows reports per-cascade counts', () => {
    const bag: Record<string, unknown> = {};
    const host = { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null };
    const inst = installEnhancedGraphics({ sceneManager: host, controller: fixedController({ ...presetEffects('high') }), setShaderExtension: () => {}, debugBag: bag, features: [installShadows] });
    expect(inst.shader.ids).toEqual(['shadows']);
    expect(inst.pipeline.frameHookIds).toEqual(['scaffold', 'shadows']);
    const dbg = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
    expect(dbg.set('shadowAlphaCasters', false)).toBe(true);
    expect(casterSwitches.alphaCasters).toBe(false);
    const info = dbg.info().shadows as { near: { calls: number; size: number }; far: { size: number } };
    expect([info.near.size, info.far.size, info.near.calls]).toEqual([2048, 1024, 0]);
    inst.uninstall();
    expect(surfaceMeshHooks.prepared).toBeNull();
  });
});

const wavecScenes = (): string[] => resolveExpect('wavec').scenes.map((x) => x.name);

describe('Phase 4: gfx-ab rows', () => {
  it('noon differs, midnight and dungeon identical, opaque-vs-shadows differs at noon; wavec carries them', () => {
    const key = (r: { scene: string; a?: string; b: string }) => `${r.scene}|${r.a ?? 'classic'}|${r.b}`;
    const rows = new Map(SHADOWS_TABLE.rows.map((r) => [key(r), r.expect]));
    expect(rows.get('holtburg-noon|classic|fx:shadows')).toBe('differs');
    expect(rows.get('holtburg-midnight|classic|fx:shadows')).toBe('identical');
    expect(rows.get('dungeon|classic|fx:shadows')).toBe('identical');
    expect(rows.get('holtburg-noon-trees|fx:shadows-opaque|fx:shadows')).toBe('differs');
    expect(rows.get('holtburg-noon-trees|classic|fx:shadows')).toBe('differs');
    expect(wavecScenes()).toContain('holtburg-noon-trees');
    const wavec = resolveExpect('wavec');
    expect(wavec.rows.filter((r) => r.table === 'shadows').length).toBe(SHADOWS_TABLE.rows.length);
  });
});
