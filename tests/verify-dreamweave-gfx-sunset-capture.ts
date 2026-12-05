/**
 * Enhanced Graphics sunset: haze's sky probe and the water sky capture both draw through SkyCaptureView, which borrows
 * the frame's own sky layers (gfx/sky/capture.ts), so they draw the SAME patched dome the frame draws. Pins (no new
 * runtime code): the borrowed base pivot's dome carries the sunset layer and a live S under both option sets; the sunset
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
import { SKY_CAPTURE_HAZE, SkyCaptureView, type SkyCaptureOptions } from '../packages/renderer/src/dreamweave/gfx/sky/capture.js';
import { compileWith, programSim } from './_harness/programSim.js';
import { domePivot, type SkyMat } from './_harness/skyMaterials.js';
import { cameraAt, skyWithSun, sunAngleAt, VIEWER } from './_harness/sunDisc.js';

const WATER: SkyCaptureOptions = { stars: { pixelRatio: 0.25 }, exclude: true };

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
    group, dome, camera, sunLight, amb,
    frame() {
      const ctx: GfxFrameContext = { renderer, scene: host.scene, camera: host.camera, effects: ctrl.get().effects, env, frame: ++n };
      for (const h of hooks) h.before?.(ctx);
    },
  };
}

/** Every material under `root` through its mesh (what a render of `root` would draw), in traversal order. */
function drawnMaterials(root: THREE.Object3D): THREE.Material[] {
  const out: THREE.Material[] = [];
  root.traverse((o) => { if ((o as THREE.Mesh).isMesh) out.push((o as THREE.Mesh).material as THREE.Material); });
  return out;
}

describe('sunset: haze and water captures draw the patched dome', () => {
  for (const [name, opts] of [['haze (SKY_CAPTURE_HAZE)', SKY_CAPTURE_HAZE], ['water (exclude on)', WATER]] as const) {
    it(`the ${name} capture borrows the skyBase pivot whose dome carries the sunset layer and a live S`, () => {
      const r = rig(0.88);
      r.frame();
      const view = new SkyCaptureView();
      const draw = programSim();
      let seen: { borrowed: boolean; pivotVisible: boolean; keys: string[]; s: number[]; patched: boolean[]; domesDrawn: number } | null = null;
      view.withSky({ layers: [r.group], ambient: r.amb, sun: r.sunLight }, (root) => {
        const bases: THREE.Object3D[] = [];
        root.traverse((o) => { if (o.userData.skyBase === true) bases.push(o); });
        const mats = drawnMaterials(root).filter((m) => r.dome.mats.includes(m as SkyMat));
        seen = {
          borrowed: root.children.includes(r.group) && bases.includes(r.dome.pivot),
          pivotVisible: bases.every((b) => b.visible),
          keys: mats.map((m) => m.customProgramCacheKey()),
          s: mats.map((m) => draw(m).dwSunsetS.value),
          patched: mats.map((m) => compileWith(m).fragmentShader.includes(SUNSET_PATCH_MARK)),
          domesDrawn: mats.length,
        };
      }, opts);
      expect(seen).not.toBeNull();
      const got = seen!;
      expect(got.borrowed).toBe(true);
      expect(got.pivotVisible).toBe(true);
      expect(got.domesDrawn).toBe(2);
      for (const k of got.keys) expect(k.endsWith(SUNSET_DOME_KEY)).toBe(true);
      expect(got.patched).toEqual([true, true]);
      for (const s of got.s) expect(s).toBeGreaterThan(0.9);
      // Same uniform objects as the frame's patched dome, and the borrow is released.
      expect(sunsetUniformsOf(r.dome.mats[0]).dwSunsetS.value).toBeGreaterThan(0.9);
      expect(r.group.parent).toBeNull();
      expect(view.root.children).toHaveLength(2);
    });
  }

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
    const r = rig(0.88);
    r.frame();
    for (const m of r.dome.mats) {
      const fs = compileWith(m).fragmentShader;
      expect(patchSunsetFragment(fs, 'dome')).toContain('transpose( mat3( viewMatrix ) )');
    }
  });
});
