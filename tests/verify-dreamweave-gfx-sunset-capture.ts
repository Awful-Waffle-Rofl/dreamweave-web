/**
 * Enhanced Graphics sunset: haze's sky probe and the water sky capture both draw through SkyCaptureView, which borrows
 * the frame's own sky layers (gfx/sky/capture.ts), so they draw the SAME patched dome the frame draws. Pins (no new
 * runtime code): haze's installer hook and WaterSkyCapture.before, each on its own layer list built from the env, draw both
 * sunset-patched domes (visible up to the root) with a live S; the sunset
 * uniforms hold no camera state (a cube face camera and the main camera see one glow); the dome ray is built from the
 * DRAWING camera's viewMatrix, so each cube face sees the world-space glow.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { GFX_DEBUG_TOOLS, installEnhancedGraphics, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxFrameContext, GfxFrameHook } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
import { createSkyDetailInstaller } from '../packages/renderer/src/dreamweave/gfx/skydetail/index.js';
import { createSunsetInstaller, SUNSET_DOME_KEY, sunsetUniformsOf } from '../packages/renderer/src/dreamweave/gfx/sunset/index.js';
import { patchSunsetFragment, SUNSET_PATCH_MARK } from '../packages/renderer/src/dreamweave/gfx/sunset/shader.js';
import { createHazeInstaller } from '../packages/renderer/src/dreamweave/gfx/haze/index.js';
import { WaterSkyCapture, type WaterSkySink } from '../packages/renderer/src/dreamweave/gfx/water/skyCapture.js';
import { compileWith, programSim } from './_harness/programSim.js';
import { dataTex, domePivot, skyMaterial, type SkyMat } from './_harness/skyMaterials.js';
import { cameraAt, skyWithSun, sunAngleAt, VIEWER } from './_harness/sunDisc.js';

function fakeController(chosen: GfxPreset): GfxController {
  const fx = (pp: GfxPreset) => (pp === 'classic' ? NO_EFFECTS : presetEffects(pp));
  let state: GfxState = { chosen, active: chosen, effects: fx(chosen), chosenEffects: fx(chosen) };
  const subs = new Set<(s: GfxState) => void>();
  return {
    get: () => state,
    subscribe: (f) => { subs.add(f); return () => { subs.delete(f); }; },
    setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false,
  };
}

const raw = (hex: number, c = new THREE.Color()): THREE.Color => c.setRGB(((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255);

/** The real installers (skydetail + sunset) at t, on a sky with a sun arc; `frame()` runs the captured frame hooks. */
function rig(t = 0.88) {
  const camera = cameraAt(VIEWER);
  const host = { scene: new THREE.Scene(), camera, frameHook: null, frameShed: null } as GfxSceneHost & { scene: THREE.Scene };
  const ctrl = fakeController('low');
  const { group } = skyWithSun(VIEWER, sunAngleAt(0.5), 96.3);
  const dome = domePivot(0x010015ee);
  group.add(dome.pivot);
  const sunLight = new THREE.DirectionalLight(0xffffff, 1); raw(0xff96a0, sunLight.color);
  const amb = new THREE.AmbientLight(0xffffff, 1); raw(0xc864ff, amb.color);
  const fog = raw(0x5a3c3c), zenith = raw(0x203050);
  const env: GfxWorldEnv = {
    ...NULL_ENV,
    skyObjects: () => group, sun: () => sunLight, ambient: () => amb, skyColors: () => ({ horizon: fog, zenith }),
    timeOfDay: () => t, dayGroupName: () => 'Clear',
  };
  const hooks: GfxFrameHook[] = [];
  const capture = (installer: GfxFeatureInstaller): GfxFeatureInstaller => (rt) => installer({
    ...rt,
    pipeline: {
      addPass: (pp) => rt.pipeline.addPass(pp),
      addCompositeStage: (s) => rt.pipeline.addCompositeStage(s),
      addFrameHook: (h) => { hooks.push(h); return rt.pipeline.addFrameHook(h); },
    },
  });
  const bag: Record<string, unknown> = {};
  installEnhancedGraphics({
    sceneManager: host, controller: ctrl, setShaderExtension: () => {}, env, debugBag: bag,
    features: [capture(createSkyDetailInstaller({ bakeDeps: { makeWorker: () => null } })), capture(createSunsetInstaller())],
  });
  void (bag[GFX_DEBUG_TOOLS] as GfxDebugTools);
  const renderer = { capabilities: { getMaxAnisotropy: () => 16 } } as unknown as THREE.WebGLRenderer;
  let n = 0;
  return {
    group, dome, camera, sunLight, amb, env,
    frame() {
      const ctx: GfxFrameContext = { renderer, scene: host.scene, camera: host.camera, effects: ctrl.get().effects, env, frame: ++n };
      for (const h of hooks) h.before?.(ctx);
    },
  };
}

/** Frame the feature hooks need beyond sunset's: what haze's colour half and the water capture read from the env. */
function captureEnv(r: ReturnType<typeof rig>, base: GfxWorldEnv, t: number): GfxWorldEnv {
  const gradient = new THREE.Mesh();
  const bg = new THREE.Color(0xc3c8dc);
  return {
    ...base,
    camera: () => r.camera, skyGradient: () => gradient, skyAmbient: () => r.amb, skyBackground: () => bg,
    timeOfDay: () => t, dayGroup: () => 4, cloudTime: () => 0, worldFogActive: () => true, distanceFogEnabled: () => true,
    mapView: () => false, fogHost: () => ({ setFogExtension: () => {} }),
  };
}

/** A renderer fake: records, at each render(), the meshes the root draws (visible all the way up to the root). */
function recordingRenderer() {
  const clear = new THREE.Color(0x123456);
  let target: unknown = null, face = 0, mip = 0;
  const draws: Array<{ root: THREE.Object3D; meshes: THREE.Mesh[]; hiddenAncestor: boolean }> = [];
  const visibleUp = (o: THREE.Object3D, root: THREE.Object3D): boolean => { for (let p: THREE.Object3D | null = o; p && p !== root; p = p.parent) if (!p.visible) return false; return true; };
  const r = {
    autoClear: false, autoClearColor: false, autoClearDepth: true, autoClearStencil: false,
    coordinateSystem: THREE.WebGLCoordinateSystem, xr: { enabled: false },
    info: { render: { calls: 0, triangles: 0, points: 0, lines: 0, frame: 0 } },
    extensions: { has: () => false },
    getRenderTarget: () => target, getActiveCubeFace: () => face, getActiveMipmapLevel: () => mip,
    setRenderTarget: (t: unknown, f = 0, m = 0) => { target = t; face = f; mip = m; },
    getClearColor: (c: THREE.Color) => c.copy(clear), getClearAlpha: () => 1, setClearColor: (c: THREE.Color) => { clear.copy(c); },
    getDrawingBufferSize: (out: THREE.Vector2) => out.set(1600, 1000), getPixelRatio: () => 1,
    render(root: THREE.Object3D) {
      const all: THREE.Mesh[] = [];
      root.traverse((o) => { if ((o as THREE.Mesh).isMesh) all.push(o as THREE.Mesh); });
      const meshes = all.filter((m) => visibleUp(m, root));
      draws.push({ root, meshes, hiddenAncestor: meshes.length !== all.filter((m) => m.visible).length });
    },
  };
  return { r: r as unknown as THREE.WebGLRenderer, draws };
}

/** What a capture draws, read back: the dome materials among its drawn meshes and what the program in use holds. */
function domeReport(r: ReturnType<typeof rig>, meshes: THREE.Mesh[]) {
  const draw = programSim();
  const mats = meshes.map((m) => m.material as THREE.Material).filter((m) => r.dome.mats.includes(m as SkyMat));
  return {
    count: mats.length,
    distinct: new Set(mats).size,
    keysEndWithSunset: mats.every((m) => m.customProgramCacheKey().endsWith(SUNSET_DOME_KEY)),
    patched: mats.map((m) => compileWith(m).fragmentShader.includes(SUNSET_PATCH_MARK)),
    s: mats.map((m) => draw(m).dwSunsetS.value),
  };
}

describe('sunset: haze\'s probe and the water sky capture, driven through their real callers, draw the patched dome', () => {
  it('haze: createHazeInstaller\'s frame hook (HazeSkyView.withSky on the layers it builds from the env) draws both sunset-patched domes with a live S', () => {
    const r = rig(0.88);
    r.frame(); // the sunset hook has run: S is live
    const env = captureEnv(r, r.env, 0.88);
    const scene = new THREE.Scene();
    scene.add(r.camera);
    type Hook = { id: string; before?: (c: unknown) => void };
    const hooks: Hook[] = [];
    let listener: ((e: unknown, env: unknown) => void) | null = null;
    const rt = {
      pipeline: { addFrameHook: (h: Hook) => { hooks.push(h); return () => {}; } },
      shader: { add: () => () => {} },
      env: () => env, state: () => ({ active: 'low' }),
      onEffects: (fn: (e: unknown, env: unknown) => void) => { listener = fn; return () => {}; },
      debugInfo: () => () => {}, debugSwitch: () => () => {},
    };
    createHazeInstaller(() => 0)(rt as never);
    listener!(presetEffects('low'), env);
    const f = recordingRenderer();
    for (const h of hooks) h.before?.({ renderer: f.r, scene, camera: r.camera, env, effects: presetEffects('low'), frame: 1 });
    expect(f.draws).toHaveLength(6); // one probe refresh: six faces
    for (const d of f.draws) {
      expect(d.hiddenAncestor).toBe(false);
      const rep = domeReport(r, d.meshes);
      expect(rep).toEqual({ count: 2, distinct: 2, keysEndWithSunset: true, patched: [true, true], s: [rep.s[0], rep.s[0]] });
      expect(rep.s[0]).toBeGreaterThan(0.9);
    }
    // The probe's root is the SkyCaptureView root, released after the call.
    expect(f.draws[0].root.name).toBe('dw_haze_sky_view');
    expect(f.draws[0].root.children).toHaveLength(2);
  });

  it('water: WaterSkyCapture.before (its own layer list and sources from the env) draws both sunset-patched domes with a live S, and releases the borrowed layers', () => {
    const r = rig(0.88);
    r.frame();
    const env = captureEnv(r, r.env, 0.88);
    const scene = new THREE.Scene();
    scene.add(r.camera);
    const sink: WaterSkySink = { cube: { value: null }, on: { value: 0 } };
    const cap = new WaterSkyCapture({ sink, waterPresent: () => true, now: () => 0 });
    const f = recordingRenderer();
    cap.before({ renderer: f.r, scene, camera: r.camera, env, effects: presetEffects('low'), frame: 1 }, 2);
    expect(cap.report().faces).toBe(6);
    expect(f.draws).toHaveLength(6); // the first capture is a full refresh
    for (const d of f.draws) {
      expect(d.hiddenAncestor).toBe(false);
      const rep = domeReport(r, d.meshes);
      expect(rep).toEqual({ count: 2, distinct: 2, keysEndWithSunset: true, patched: [true, true], s: [rep.s[0], rep.s[0]] });
      expect(rep.s[0]).toBeGreaterThan(0.9);
    }
    expect(f.draws[0].root).toBe(cap.view.root);
    expect(cap.view.root.children).toHaveLength(2); // only its own proxy lights: the borrow is released
  });

  it('the sunset uniforms carry no camera state: rotating the main camera 90 deg between two frames at the same t leaves S, azimuth and colours unchanged', () => {
    const r = rig(0.88);
    const u = sunsetUniformsOf(r.dome.mats[0]);
    const read = () => ({ s: u.dwSunsetS.value, az: u.dwSunsetAz.value.toArray(), glow: u.dwSunsetGlow.value.toArray(), upper: u.dwSunsetUpper.value.toArray(), belt: u.dwSunsetBelt.value.toArray(), tint: u.dwSunsetTint.value.toArray() });
    r.frame();
    const north = read();
    expect(north.s).toBeGreaterThan(0.9);
    expect(Math.hypot(north.az[0], north.az[2])).toBeGreaterThan(0.99);
    // Turn the camera 90 degrees about its own position (east), same t.
    r.camera.lookAt(VIEWER.x + 10, VIEWER.y, VIEWER.z);
    r.camera.updateMatrixWorld(true);
    r.frame();
    const east = read();
    expect(east).toEqual(north);
    // Control: a view-space azimuth would differ between the two headings (the camera really did turn).
    const viewSpace = (c: THREE.Camera) => new THREE.Vector3(...north.az).transformDirection(c.matrixWorldInverse.copy(c.matrixWorld).invert()).toArray();
    expect(viewSpace(r.camera)).not.toEqual(viewSpace(cameraAt(VIEWER)));
  });

  it('the dome ray comes from the drawing camera (viewMatrix), so a cube face camera sees the world-space glow', () => {
    const raw = compileWith(skyMaterial(dataTex(8, 8), { base: true })).fragmentShader;
    expect(raw).not.toContain(SUNSET_PATCH_MARK);
    expect(raw).not.toContain('viewMatrix ) )');
    expect(patchSunsetFragment(raw, 'dome')).toContain('transpose( mat3( viewMatrix ) )');
  });
});
