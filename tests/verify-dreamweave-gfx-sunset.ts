/**
 * Enhanced Graphics sunset (effect `sunset`, dreamweave/gfx/sunset): the effect flag and install order, the dome fragment
 * patch, the GLSL helpers against their TS mirrors, and the material lifecycle on the real installer next to skydetail:
 * the program IN USE (programSim, a per-material model of three's program cache) receives the live values, layers survive
 * the day-group rebuild, Classic round trips and override toggles, and noon and midnight draw nothing. Every assertion
 * calls the shipped functions (no source text is read).
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { GFX_DEBUG_TOOLS, GFX_FEATURES, installEnhancedGraphics, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxEffects, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxFrameContext, GfxFrameHook } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import type { GfxFeatureInstaller } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
import { cloudUniformsOf, createCloudsInstaller } from '../packages/renderer/src/dreamweave/gfx/clouds/index.js';
import { createSkyDetailInstaller, installSkyDetail, SKYDETAIL_DISC_KEY, SKYDETAIL_DOME_KEY } from '../packages/renderer/src/dreamweave/gfx/skydetail/index.js';
import { skyLayerIds } from '../packages/renderer/src/dreamweave/gfx/skydetail/patchStack.js';
import {
  createSunsetInstaller, installSunset, SUNSET_DEBUG_INFO, SUNSET_DEBUG_PROBE, SUNSET_DEBUG_VALUES, SUNSET_DISC_KEY, SUNSET_DOME_KEY, SUNSET_HOOK_ID,
  sunsetUniformsOf, type SunsetFeature,
} from '../packages/renderer/src/dreamweave/gfx/sunset/index.js';
import {
  patchSunsetFragment, sunsetAnti, sunsetHelpersGlsl, sunsetHigh, sunsetLow, sunsetSide, SUNSET_PATCH_MARK,
} from '../packages/renderer/src/dreamweave/gfx/sunset/shader.js';
import { createSunsetColours, deriveSunsetColours, sunsetStrength } from '../packages/renderer/src/dreamweave/gfx/sunset/model.js';
import { createSunsetSun, sunsetSun } from '../packages/renderer/src/dreamweave/gfx/sunset/sunState.js';
import { SUNSET_BELT_MIX, SUNSET_FOG_PULL, SUNSET_MAX_LUMA, SUNSET_SUN_MIX } from '../packages/renderer/src/dreamweave/gfx/sunset/tuning.js';
import { HAZE_K, hazeFogColour } from '../packages/renderer/src/dreamweave/gfx/haze/shader.js';
import { mathObjectsMadeBy } from './_harness/allocCounter.js';
import { glslFunction } from './_harness/glslEval.js';
import { compileWith, programSim } from './_harness/programSim.js';
import { dataTex, domePivot, skyMaterial, type SkyMat } from './_harness/skyMaterials.js';
import { cameraAt, skyWithSun, sunAngleAt, VIEWER } from './_harness/sunDisc.js';

// ---------------------------------------------------------------- fixtures

function fakeController(chosen: GfxPreset = 'classic'): GfxController {
  const fx = (pp: GfxPreset) => (pp === 'classic' ? NO_EFFECTS : presetEffects(pp));
  let state: GfxState = { chosen, active: chosen, effects: fx(chosen), chosenEffects: fx(chosen) };
  const subs = new Set<(s: GfxState) => void>();
  const set = (s: GfxState) => { state = s; for (const f of [...subs]) f(state); };
  return {
    get: () => state,
    subscribe: (f) => { subs.add(f); return () => { subs.delete(f); }; },
    setPreset: (pp) => set({ chosen: pp, active: pp, effects: fx(pp), chosenEffects: fx(pp) }),
    setEffects: (patch) => set({ ...state, effects: { ...state.effects, ...patch }, chosenEffects: { ...state.chosenEffects, ...patch } }),
    shed: () => false,
    restore: () => false,
  };
}

/** A colour from retail's raw display-space bytes (SkyboxRenderer's convention: no colour-space conversion). */
const raw = (hex: number, c = new THREE.Color()): THREE.Color => c.setRGB(((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255);

/** Cloudy 0.90 as retail interpolates it: sun ff96a0, fog 5a3c3c, ambient c864ff. */
const CLOUDY_SUN = 0xff96a0, CLOUDY_FOG = 0x5a3c3c, CLOUDY_AMB = 0xc864ff;

interface SunsetEnvState {
  t: number;
  name: string;
  sealed: boolean;
  override: boolean;
  transition: number;
  daylight: boolean;
}

interface Rig {
  ctrl: GfxController;
  group: THREE.Group;
  sunMesh: THREE.Mesh;
  dome: ReturnType<typeof domePivot>;
  /** The cloud layer's material (a retail-lit sky material with a 256 x 256 map), when the rig was built with clouds. */
  cloudMat: SkyMat;
  env: GfxWorldEnv;
  st: SunsetEnvState;
  sunLight: THREE.DirectionalLight;
  amb: THREE.AmbientLight;
  fog: THREE.Color;
  debug: GfxDebugTools;
  feature: () => SunsetFeature;
  /** Replace the dome pivot (a day-group rebuild); returns the new one. */
  rebuild(): ReturnType<typeof domePivot>;
  /** Run every captured frame hook's `before`, in install order. */
  frame(effects?: Readonly<GfxEffects>): void;
  info(): Record<string, unknown>;
}

function rig(o: { preset?: GfxPreset; t?: number; group?: string; skydetail?: boolean; sunMaterial?: 'lambert'; clouds?: boolean } = {}): Rig {
  const host = { scene: new THREE.Scene(), camera: cameraAt(VIEWER), frameHook: null, frameShed: null } as GfxSceneHost & { scene: THREE.Scene };
  const ctrl = fakeController(o.preset ?? 'low');
  if (o.skydetail === false) ctrl.setEffects({ skydetail: false });
  const st: SunsetEnvState = { t: o.t ?? 0.88, name: o.group ?? 'Clear', sealed: false, override: false, transition: 0, daylight: false };
  const { group, pivot: sunPivot } = skyWithSun(VIEWER, sunAngleAt(0.5), 96.3);
  const sunMesh = sunPivot.children[0] as THREE.Mesh;
  // The retail sun quad is a retail-lit additive Lambert (the fixture's default is a plain textured basic material).
  if (o.sunMaterial === 'lambert') sunMesh.material = skyMaterial(dataTex(32, 32), { additive: true });
  const dome = { current: domePivot(0x010015ee) };
  group.add(dome.current.pivot);
  const cloudMat = skyMaterial(dataTex(256, 256));
  if (o.clouds) {
    const cloudPivot = new THREE.Group();
    cloudPivot.userData.skyCloud = true;
    cloudPivot.add(new THREE.Mesh(new THREE.BufferGeometry(), cloudMat));
    group.add(cloudPivot);
  }
  const sunLight = new THREE.DirectionalLight(0xffffff, 1);
  sunLight.position.set(0, 200, 50);
  raw(CLOUDY_SUN, sunLight.color);
  const amb = new THREE.AmbientLight(0xffffff, 1);
  raw(CLOUDY_AMB, amb.color);
  const fog = raw(CLOUDY_FOG);
  const zenith = raw(0x203050);
  const env: GfxWorldEnv = {
    ...NULL_ENV,
    skyObjects: () => group, sun: () => sunLight, ambient: () => amb, skyColors: () => ({ horizon: fog, zenith }),
    timeOfDay: () => st.t, dayGroupName: () => st.name, alwaysDaylight: () => st.daylight,
    fogOverrideActive: () => st.override, fogOverrideTransition: () => st.transition, sealedInterior: () => st.sealed,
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
  let feature: SunsetFeature | null = null;
  const bag: Record<string, unknown> = {};
  installEnhancedGraphics({
    sceneManager: host, controller: ctrl, setShaderExtension: () => {}, env, debugBag: bag,
    features: [...(o.clouds ? [capture(createCloudsInstaller())] : []), capture(createSkyDetailInstaller({ bakeDeps: { makeWorker: () => null } })), capture(createSunsetInstaller((f) => { feature = f; }))],
  });
  const renderer = { capabilities: { getMaxAnisotropy: () => 16 } } as unknown as THREE.WebGLRenderer;
  const debug = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
  let n = 0;
  return {
    ctrl, group, sunMesh, cloudMat, get dome() { return dome.current; }, env, st, sunLight, amb, fog, debug,
    feature: () => feature!,
    rebuild() {
      group.remove(dome.current.pivot);
      dome.current = domePivot(0x010015ee);
      group.add(dome.current.pivot);
      return dome.current;
    },
    frame(effects) {
      const ctx: GfxFrameContext = { renderer, scene: host.scene, camera: host.camera, effects: effects ?? ctrl.get().effects, env, frame: ++n };
      for (const h of hooks) h.before?.(ctx);
    },
    info: () => debug.info().sunset as Record<string, unknown>,
  };
}

/** Everything about a material the stack must give back exactly. */
function snapshot(m: SkyMat) {
  return {
    onBeforeCompile: m.onBeforeCompile,
    ownCompile: Object.prototype.hasOwnProperty.call(m, 'onBeforeCompile'),
    customProgramCacheKey: m.customProgramCacheKey,
    ownKey: Object.prototype.hasOwnProperty.call(m, 'customProgramCacheKey'),
    key: m.customProgramCacheKey(),
    map: m.map,
    dithering: m.dithering,
    blending: m.blending,
    fragment: compileWith(m).fragmentShader,
  };
}

const S_OF = (r: Rig): number => sunsetStrength(sunsetSun(r.env, VIEWER, createSunsetSun()).elevationDeg);

// ---------------------------------------------------------------- flag and install order

describe('sunset: the effect flag', () => {
  it('sunset is a flag, off in Classic and NO_EFFECTS, on from Low; installed right after skydetail', () => {
    expect(NO_EFFECTS.sunset).toBe(false);
    expect(presetEffects('classic').sunset).toBe(false);
    for (const p of ['low', 'medium', 'high'] as const) expect(presetEffects(p).sunset).toBe(true);
    expect(GFX_FEATURES.indexOf(installSunset)).toBe(GFX_FEATURES.indexOf(installSkyDetail) + 1);
  });
});

// ---------------------------------------------------------------- the fragment patch

describe('sunset: the dome fragment patch', () => {
  it('dome patch: one term after colorspace_fragment behind dwSunsetS > 0.0, the ray from viewMatrix, probe inside the branch; throws without the anchor', () => {
    const fs = compileWith(skyMaterial(dataTex(8, 8), { base: true })).fragmentShader;
    const out = patchSunsetFragment(fs, 'dome');
    const branch = out.indexOf('if ( dwSunsetS > 0.0 )');
    expect(branch).toBeGreaterThan(out.indexOf('#include <colorspace_fragment>'));
    expect(branch).toBeLessThan(out.indexOf('#include <fog_fragment>'));
    expect(out).toContain('transpose( mat3( viewMatrix ) ) * normalize( - vViewPosition )');
    // The probe line sits inside the branch (before its closing brace, after its opening one).
    const probe = out.indexOf('if ( dwSunsetProbe > 0.5 )');
    expect(probe).toBeGreaterThan(branch);
    expect(probe).toBeLessThan(out.indexOf('#include <fog_fragment>'));
    // The uniforms and helpers are declared once, before main().
    expect(out.indexOf(SUNSET_PATCH_MARK)).toBeLessThan(out.indexOf('void main() {'));
    expect(out.split(SUNSET_PATCH_MARK).length).toBe(2);
    expect(patchSunsetFragment(out, 'dome')).toBe(out);
    expect(() => patchSunsetFragment(fs.replace('#include <colorspace_fragment>', ''), 'dome')).toThrow(/colorspace_fragment/);
    expect(() => patchSunsetFragment(fs.replace('void main() {', 'void notmain() {'), 'dome')).toThrow(/main/);
  });

  it('the patch composes over skydetail\'s: both marks present, skydetail\'s text first, one program', () => {
    const r = rig();
    r.frame();
    const m = r.dome.mats[0];
    expect(skyLayerIds(m)).toEqual(['skydetail', 'sunset']);
    const fs = compileWith(m).fragmentShader;
    expect(fs).toContain('uniform float dwSkyOn;');
    expect(fs).toContain(SUNSET_PATCH_MARK);
    expect(fs.indexOf('uniform float dwSkyOn;')).toBeLessThan(fs.indexOf(SUNSET_PATCH_MARK));
  });

  it('GLSL helpers evaluate to the TS mirrors (glslEval)', () => {
    const fns = sunsetHelpersGlsl('dwSunset').split(/(?=^float )/m).filter((s) => s.trim());
    expect(fns).toHaveLength(4);
    const by = new Map(fns.map((src) => [/^float (\w+)\(/.exec(src)![1], glslFunction(src)]));
    const ts: Record<string, (x: number) => number> = { dwSunsetSide: sunsetSide, dwSunsetAnti: sunsetAnti, dwSunsetLow: sunsetLow, dwSunsetHigh: sunsetHigh };
    expect([...by.keys()].sort()).toEqual(Object.keys(ts).sort());
    const cs = [-1, -0.5, 0, 0.34, 0.5, 0.94, 1];
    const hs = [0, 0.05, 0.14, 0.3, 0.5, 1];
    for (const name of ['dwSunsetSide', 'dwSunsetAnti']) for (const c of cs) expect(Math.abs((by.get(name)!(c) as number) - ts[name](c))).toBeLessThan(1e-6);
    for (const name of ['dwSunsetLow', 'dwSunsetHigh']) for (const h of hs) expect(Math.abs((by.get(name)!(h) as number) - ts[name](h))).toBeLessThan(1e-6);
    // The mirrors have the shape the patch relies on: not constants.
    expect(sunsetSide(1)).toBe(1);
    expect(sunsetSide(-1)).toBeLessThan(0.2);
    expect(sunsetAnti(-1)).toBe(1);
    expect(sunsetAnti(1)).toBe(0);
    expect(sunsetLow(0)).toBe(1);
    expect(sunsetHigh(0)).toBe(1);
    expect(sunsetHigh(1)).toBe(0);
  });
});

// ---------------------------------------------------------------- the consumer

describe('sunset: the dome program in use', () => {
  it('consumer: the dome program IN USE receives the live values (S, W, azimuth, colours), and a changed retail colour arrives next frame', () => {
    const draw = programSim();
    const r = rig({ t: 0.88, group: 'Clear' });
    r.frame();
    const u = draw(r.dome.mats[0]);
    const sun = sunsetSun(r.env, VIEWER, createSunsetSun());
    expect(u.dwSunsetS).toBe(sunsetUniformsOf(r.dome.mats[0]).dwSunsetS);
    expect(u.dwSunsetS.value).toBeGreaterThan(0.9);
    expect(u.dwSunsetS.value).toBeCloseTo(sunsetStrength(sun.elevationDeg) * 1, 9);
    expect(u.dwSunsetAz.value.toArray()).toEqual(sun.azimuth.toArray());
    expect(u.dwSunsetSunMix.value).toBe(SUNSET_SUN_MIX);
    expect(u.dwSunsetBeltMix.value).toBe(SUNSET_BELT_MIX);
    const want = createSunsetColours();
    deriveSunsetColours({ sun: r.sunLight.color, fog: r.fog, ambient: r.amb.color }, sunsetStrength(sun.elevationDeg), want);
    expect(u.dwSunsetGlow.value.equals(want.glow)).toBe(true);
    expect(u.dwSunsetUpper.value.equals(want.upper)).toBe(true);
    expect(u.dwSunsetBelt.value.equals(want.belt)).toBe(true);
    expect(u.dwSunsetTint.value.equals(want.tint)).toBe(true);
    expect(want.glow.r + want.glow.g + want.glow.b).toBeGreaterThan(0);
    r.sunLight.color.setRGB(1, 0.5, 0.5); r.frame();
    expect(u.dwSunsetGlow.value.equals(want.glow)).toBe(false);   // read every frame, not cached
    // Both domes get the same values through their own uniform objects.
    const u1 = draw(r.dome.mats[1]);
    expect(u1.dwSunsetS).not.toBe(u.dwSunsetS);
    expect(u1.dwSunsetS.value).toBe(u.dwSunsetS.value);
    expect(u1.dwSunsetGlow.value.equals(u.dwSunsetGlow.value)).toBe(true);
  });

  it('fog seam: S = 1 and SUNSET_FOG_PULL = 1 (the sunsetFogPull debug value through the model) put the horizon glow exactly on the raw fog bytes', () => {
    const draw = programSim();
    const r = rig({ t: 0.88, group: 'Clear' });
    r.frame();
    const u = draw(r.dome.mats[0]);
    expect(u.dwSunsetS.value).toBe(1);
    // Control: the shipped pull leaves the glow off the fog.
    expect(SUNSET_FOG_PULL).toBeLessThan(1);
    expect(u.dwSunsetGlow.value.equals(r.fog)).toBe(false);
    expect(r.debug.set(SUNSET_DEBUG_VALUES.fogPull, 1)).toBe(true);
    r.frame();
    const g = u.dwSunsetGlow.value;
    expect([g.r, g.g, g.b].map((v) => Math.round(v * 255))).toEqual([0x5a, 0x3c, 0x3c]);
    expect(Math.abs(g.r - r.fog.r) + Math.abs(g.g - r.fog.g) + Math.abs(g.b - r.fog.b)).toBeLessThan(1e-6);
    // A pull above 1 is clamped to 1 (never past the fog), and 0 puts the glow back on the saturated sun colour.
    r.debug.set(SUNSET_DEBUG_VALUES.fogPull, 7); r.frame();
    expect(Math.abs(g.r - r.fog.r)).toBeLessThan(1e-6);
    r.debug.set(SUNSET_DEBUG_VALUES.fogPull, 0); r.frame();
    expect(g.r).toBeGreaterThan(0.9);
  });

  it('goal 3 seam at the shipped constants: dome pixel at h = 0 toward the sun (c = 1) vs the haze land colour, Cloudy 0.90, S = 1 (reports the gap, no threshold)', () => {
    const sun = raw(CLOUDY_SUN), fog = raw(CLOUDY_FOG), amb = raw(CLOUDY_AMB);
    const col = createSunsetColours();
    expect(deriveSunsetColours({ sun, fog, ambient: amb }, 1, col)).toBe(true);
    const mixv = (a: readonly number[], b: readonly number[], t: number): number[] => [0, 1, 2].map((i) => a[i] + (b[i] - a[i]) * t);
    const rows: string[] = [];
    // Representative retail dome horizon colours: the fog (SkyboxRenderer's horizonColor) and a lighter hazy horizon.
    for (const [label, retailDome] of [['dome=fog', [fog.r, fog.g, fog.b]], ['dome=hazy 0.55,0.45,0.5', [0.55, 0.45, 0.5]]] as const) {
      // Mirrors of the dome term (shader.ts DOME_TERM) at h = 0, c = 1.
      const wSun = Math.min(1, Math.max(0, SUNSET_SUN_MIX * sunsetSide(1) * sunsetHigh(0) * 1));
      const wBelt = Math.min(1, Math.max(0, SUNSET_BELT_MIX * sunsetAnti(1) * sunsetLow(0) * 1));
      const sunCol = mixv([col.upper.r, col.upper.g, col.upper.b], [col.glow.r, col.glow.g, col.glow.b], sunsetLow(0));
      const dome = mixv(mixv(retailDome, sunCol, wSun), [col.belt.r, col.belt.g, col.belt.b], wBelt);
      // Land under haze: mix(fog, sky, HAZE_K) through the 1.15x luminance cap; the probe sees the sunset dome pixel.
      const land = hazeFogColour([fog.r, fog.g, fog.b], dome, HAZE_K, 1);
      const diff = [0, 1, 2].map((i) => dome[i] - land[i]);
      for (const v of [...dome, ...land, ...diff]) expect(Number.isFinite(v)).toBe(true);
      expect(wSun).toBeCloseTo(SUNSET_SUN_MIX, 9);
      expect(wBelt).toBe(0);
      const b = (v: readonly number[]): string => v.map((x) => (x * 255).toFixed(1)).join(',');
      rows.push(`${label}: dome=[${b(dome)}] land=[${b(land)}] dome-land=[${b(diff)}] maxAbs=${(Math.max(...diff.map(Math.abs)) * 255).toFixed(1)}/255`);
    }
    console.log(`SEAM Cloudy 0.90 S=1 (bytes 0-255):\n  ${rows.join('\n  ')}`);
  });

  it('sun and belt mix debug values reach the program in use as uniforms (clamped to 0..1)', () => {
    const draw = programSim();
    const r = rig();
    r.frame();
    const u = draw(r.dome.mats[0]);
    expect(r.debug.set(SUNSET_DEBUG_VALUES.sunMix, 0.4)).toBe(true);
    expect(r.debug.set(SUNSET_DEBUG_VALUES.beltMix, 3)).toBe(true);
    r.frame();
    expect(u.dwSunsetSunMix.value).toBe(0.4);
    expect(u.dwSunsetBeltMix.value).toBe(1);
    expect(r.info().sunMix).toBe(0.4);
  });

  it('every sunset colour the program receives stays under SUNSET_MAX_LUMA', () => {
    const draw = programSim();
    const r = rig();
    r.sunLight.color.setRGB(1, 1, 1); r.amb.color.setRGB(1, 1, 1); r.fog.setRGB(1, 1, 1);
    r.frame();
    const u = draw(r.dome.mats[0]);
    for (const k of ['dwSunsetGlow', 'dwSunsetUpper', 'dwSunsetBelt'] as const) {
      const c = u[k].value as THREE.Color;
      expect(0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b).toBeLessThanOrEqual(SUNSET_MAX_LUMA + 1e-9);
    }
  });

  it('W: Cloudy S is 0.35 of Clear at the same t; an unmapped name is 1', () => {
    const draw = programSim();
    const r = rig({ t: 0.88, group: 'Clear' });
    r.frame();
    const u = draw(r.dome.mats[0]);
    const clear = u.dwSunsetS.value as number;
    expect(clear).toBeGreaterThan(0.9);
    r.st.name = 'Cloudy'; r.frame();
    expect(u.dwSunsetS.value).toBeCloseTo(clear * 0.35, 9);
    expect(r.info().w).toBeCloseTo(0.35, 9);
    for (const name of ['Unknown', '', 'Sunny', 'Polka']) { r.st.name = name; r.frame(); expect(u.dwSunsetS.value).toBeCloseTo(clear, 9); }
    r.st.name = 'Rainy'; r.frame();
    expect(u.dwSunsetS.value).toBeCloseTo(clear * 0.35, 9);
    expect(r.info().group).toBe('Rainy');
  });

  it('noon (0.5) and midnight (0.02): dwSunsetS is exactly 0, reason day / no-arc', () => {
    const draw = programSim();
    const r = rig({ t: 0.5 });
    r.frame();
    const u = draw(r.dome.mats[0]);
    expect(u.dwSunsetS.value).toBe(0);
    expect(r.info().lastReason).toBe('day');
    r.st.t = 0.02; r.frame();
    expect(u.dwSunsetS.value).toBe(0);
    expect(r.info().lastReason).toBe('no-arc');
    // Still patched (the branch is what makes it retail), so the layers are on the material.
    expect(skyLayerIds(r.dome.mats[0])).toEqual(['skydetail', 'sunset']);
    // And a drawn frame says so.
    r.st.t = 0.88; r.frame();
    expect(r.info().lastReason).toBe('drawn');
  });

  it('sealed: dwSunsetS 0, reason sealed', () => {
    const draw = programSim();
    const r = rig({ t: 0.88 });
    r.frame();
    const u = draw(r.dome.mats[0]);
    expect(u.dwSunsetS.value).toBeGreaterThan(0.9);
    r.st.sealed = true; r.frame();
    expect(u.dwSunsetS.value).toBe(0);
    expect(r.info().lastReason).toBe('sealed');
    r.st.sealed = false; r.frame();
    expect(u.dwSunsetS.value).toBeGreaterThan(0.9);
  });

  it('no arc or no light: Always Daylight, a missing sun, ambient or sky colours, no sky group each give S 0 and say why', () => {
    const draw = programSim();
    const r = rig({ t: 0.88 });
    r.frame();
    const u = draw(r.dome.mats[0]);
    r.st.daylight = true; r.frame();
    expect([u.dwSunsetS.value, r.info().lastReason]).toEqual([0, 'no-arc']);
    r.st.daylight = false; r.frame();
    expect(u.dwSunsetS.value).toBeGreaterThan(0.9);
    // A non-finite retail colour is refused by the model: S 0.
    r.sunLight.color.setRGB(Number.NaN, 0, 0); r.frame();
    expect([u.dwSunsetS.value, r.info().lastReason]).toEqual([0, 'no-sky']);
    r.sunLight.color.setRGB(1, 0.5, 0.5); r.frame();
    expect(u.dwSunsetS.value).toBeGreaterThan(0.9);
  });
});

// ---------------------------------------------------------------- lifecycle

describe('sunset: material lifecycle next to skydetail', () => {
  it('day-group rebuild at t 0.88 (Review Focus 1): new dome materials carry [skydetail, sunset] in their FIRST program; old ones restored to the exact pre-patch snapshot', () => {
    const draw = programSim();
    const r = rig({ t: 0.88 });
    const before = r.dome.mats.map(snapshot);
    r.frame();
    expect(r.dome.mats.map((m) => m.customProgramCacheKey())).toEqual(before.map((s) => `${s.key}${SKYDETAIL_DOME_KEY}${SUNSET_DOME_KEY}`));
    const old = r.dome.mats;
    const fresh = r.rebuild();
    const freshBefore = fresh.mats.map(snapshot);
    r.frame();
    for (const m of fresh.mats) {
      expect(skyLayerIds(m)).toEqual(['skydetail', 'sunset']);
      const u = draw(m);   // the FIRST program this material compiles
      expect(u.dwSunsetS).toBe(sunsetUniformsOf(m).dwSunsetS);
      expect(u.dwSunsetS.value).toBeGreaterThan(0.9);
      expect(u.dwSkyOn).toBeDefined();
      expect(m.customProgramCacheKey()).toBe(`${freshBefore[fresh.mats.indexOf(m)].key}${SKYDETAIL_DOME_KEY}${SUNSET_DOME_KEY}`);
    }
    old.forEach((m, i) => {
      expect(skyLayerIds(m)).toEqual([]);
      expect(snapshot(m)).toEqual(before[i]);
      expect(sunsetUniformsOf(m).dwSunsetS.value).toBe(0);
    });
    expect(r.info().domes).toBe(2);
  });

  it('Low -> Classic -> Low (Review Focus 2): first compile patched, then retail, then patched again, uniforms of both layers in the program in use', () => {
    const draw = programSim();
    const r = rig({ t: 0.88 });
    const m = r.dome.mats[0];
    const pristine = snapshot(m);
    r.frame();
    let u = draw(m);
    expect([u.dwSunsetS, u.dwSkyOn].every((x) => x !== undefined)).toBe(true);
    expect(u.dwSunsetS.value).toBeGreaterThan(0.9);
    r.ctrl.setPreset('classic');
    expect(skyLayerIds(m)).toEqual([]);
    u = draw(m);
    expect(u.dwSunsetS).toBeUndefined();
    expect(u.dwSkyOn).toBeUndefined();
    expect(snapshot(m)).toEqual(pristine);
    r.ctrl.setPreset('low');
    r.frame();
    u = draw(m);
    expect(u.dwSunsetS).toBe(sunsetUniformsOf(m).dwSunsetS);
    expect(u.dwSkyOn).toBeDefined();
    expect(u.dwSunsetS.value).toBeGreaterThan(0.9);
    expect(m.customProgramCacheKey()).toBe(`${pristine.key}${SKYDETAIL_DOME_KEY}${SUNSET_DOME_KEY}`);
  });

  it('skydetail override off then on while sunset stays on (Review Focus 2): key base|dwSunsetDome, then base|dwSkyDome|dwSunsetDome, dwSunsetS in the program in use each time; dithering only while skydetail is on', () => {
    const draw = programSim();
    const r = rig({ t: 0.88 });
    const m = r.dome.mats[0];
    const base = snapshot(m).key;
    expect(m.dithering).toBe(false);
    r.frame();
    expect([m.customProgramCacheKey(), m.dithering]).toEqual([`${base}${SKYDETAIL_DOME_KEY}${SUNSET_DOME_KEY}`, true]);
    expect(draw(m).dwSunsetS.value).toBeGreaterThan(0.9);
    r.ctrl.setEffects({ skydetail: false });
    r.frame();
    expect([m.customProgramCacheKey(), m.dithering]).toEqual([`${base}${SUNSET_DOME_KEY}`, false]);
    let u = draw(m);
    expect(u.dwSunsetS).toBe(sunsetUniformsOf(m).dwSunsetS);
    expect(u.dwSunsetS.value).toBeGreaterThan(0.9);
    expect(u.dwSkyOn).toBeUndefined();
    r.ctrl.setEffects({ skydetail: true });
    r.frame();
    expect([m.customProgramCacheKey(), m.dithering]).toEqual([`${base}${SKYDETAIL_DOME_KEY}${SUNSET_DOME_KEY}`, true]);
    u = draw(m);
    expect(u.dwSunsetS).toBe(sunsetUniformsOf(m).dwSunsetS);
    expect(u.dwSkyOn).toBeDefined();
    expect(u.dwSunsetS.value).toBeGreaterThan(0.9);
  });

  it('environs override (Review Focus 3): transition 0, 0.5, 1, 1.2 -> S x1, x0.5, 0, 0', () => {
    const draw = programSim();
    const r = rig({ t: 0.88 });
    r.frame();
    const u = draw(r.dome.mats[0]);
    const full = u.dwSunsetS.value as number;
    expect(full).toBeGreaterThan(0.9);
    r.st.override = true;
    for (const [tr, k] of [[0, 1], [0.5, 0.5], [1, 0], [1.2, 0]] as const) {
      r.st.transition = tr; r.frame();
      expect(u.dwSunsetS.value).toBeCloseTo(full * k, 9);
    }
    r.st.override = false; r.frame();
    expect(u.dwSunsetS.value).toBeCloseTo(full, 9);
  });

  it('time jump noon -> 0.88 -> noon (Review Focus 4): S 0, then the 0.88 value, then exactly 0 (no residue)', () => {
    const draw = programSim();
    const r = rig({ t: 0.5 });
    r.frame();
    const u = draw(r.dome.mats[0]);
    expect(u.dwSunsetS.value).toBe(0);
    r.st.t = 0.88; r.frame();
    expect(u.dwSunsetS.value).toBeCloseTo(S_OF(r), 9);
    expect(u.dwSunsetS.value).toBeGreaterThan(0.9);
    r.st.t = 0.5; r.frame();
    expect(u.dwSunsetS.value).toBe(0);
  });

  it('sunset off (override) and Classic: the layer is cleared (snapshot exact when skydetail is off too), dwSunsetS 0', () => {
    const draw = programSim();
    const r = rig({ t: 0.88, skydetail: false });
    const m = r.dome.mats[0];
    const pristine = snapshot(m);
    r.frame();
    expect(skyLayerIds(m)).toEqual(['sunset']);
    expect(draw(m).dwSunsetS.value).toBeGreaterThan(0.9);
    r.ctrl.setEffects({ sunset: false });
    expect(skyLayerIds(m)).toEqual([]);
    expect(snapshot(m)).toEqual(pristine);
    expect(sunsetUniformsOf(m).dwSunsetS.value).toBe(0);
    expect(draw(m).dwSunsetS).toBeUndefined();
    expect(r.feature().wanted).toBe(false);
    r.frame();   // a frame while off draws nothing and patches nothing
    expect(skyLayerIds(m)).toEqual([]);
    expect(r.info().lastReason).toBe('off');
    r.ctrl.setEffects({ sunset: true }); r.frame();
    expect(draw(m).dwSunsetS.value).toBeGreaterThan(0.9);
    r.ctrl.setPreset('classic');
    expect(skyLayerIds(m)).toEqual([]);
    expect(snapshot(m)).toEqual(pristine);
    expect(sunsetUniformsOf(m).dwSunsetS.value).toBe(0);
    expect(r.feature().patched).toEqual([]);
  });
});

// ---------------------------------------------------------------- debug

describe('sunset: debug switch and report', () => {
  it('probe switch drives dwSunsetProbe of every patched material; the report carries the fields', () => {
    const draw = programSim();
    const r = rig({ t: 0.88, group: 'Cloudy' });
    r.frame();
    const us = r.dome.mats.map((m) => draw(m));
    expect(us.map((u) => u.dwSunsetProbe.value)).toEqual([0, 0]);
    expect(r.debug.set(SUNSET_DEBUG_PROBE, true)).toBe(true);
    expect(us.map((u) => u.dwSunsetProbe.value)).toEqual([1, 1]);
    r.frame();
    expect(us.map((u) => u.dwSunsetProbe.value)).toEqual([1, 1]);   // the frame keeps it
    const info = r.info();
    expect(Object.keys(info).sort()).toEqual(expect.arrayContaining(['wanted', 'lastReason', 'error', 'probe', 's', 'w', 'elevationDeg', 'azimuthDeg', 'group', 'domes']));
    expect(info).toMatchObject({ wanted: true, lastReason: 'drawn', error: null, probe: true, group: 'Cloudy', domes: 2 });
    expect(info.s as number).toBeGreaterThan(0.9);
    expect(info.w as number).toBeCloseTo(0.35, 9);
    expect(info.elevationDeg as number).toBeLessThan(0);
    expect(info.azimuthDeg as number).toBeGreaterThan(180);   // dusk: west
    expect(r.debug.set(SUNSET_DEBUG_PROBE, false)).toBe(true);
    expect(us.map((u) => u.dwSunsetProbe.value)).toEqual([0, 0]);
    expect(SUNSET_DEBUG_INFO).toBe('sunset');
    expect(SUNSET_HOOK_ID).toBe('sunset');
  });

  it('a patch that throws is skipped for its layer: retail draws, the report says why, the other layer still applies', () => {
    const r = rig({ t: 0.88 });
    const m = r.dome.mats[0];
    // Compile a fragment with no colorspace anchor through the material's composed hook.
    r.frame();
    const shader = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: THREE.ShaderLib.lambert.vertexShader, fragmentShader: THREE.ShaderLib.lambert.fragmentShader.replace('#include <colorspace_fragment>', '') };
    m.onBeforeCompile(shader as never, null as never);
    expect(shader.fragmentShader).not.toContain(SUNSET_PATCH_MARK);
    expect(shader.fragmentShader).toContain('uniform float dwSkyOn;');   // skydetail's layer still applied
    expect(shader.uniforms.dwSkyOn).toBeDefined();
    expect(shader.uniforms.dwSunsetS).toBeUndefined();
    expect(r.info().error).toMatch(/colorspace_fragment/);
  });
});

describe('sunset: errors are per material', () => {
  it('a dome that failed to patch keeps the report error when the disc compiles clean', () => {
    const r = rig({ t: 0.88, sunMaterial: 'lambert' });
    r.frame();
    const bad = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: THREE.ShaderLib.lambert.vertexShader, fragmentShader: THREE.ShaderLib.lambert.fragmentShader.replace('#include <colorspace_fragment>', '') };
    r.dome.mats[0].onBeforeCompile(bad as never, null as never);
    expect(r.info().error).toMatch(/colorspace_fragment/);
    const disc = r.sunMesh.material as THREE.Material;
    expect(compileWith(disc).fragmentShader).toContain(SUNSET_PATCH_MARK);   // the disc patch applied
    expect(r.info().error).toMatch(/colorspace_fragment/);                   // ...and did not erase the dome's failure
    compileWith(r.dome.mats[0]);                                             // the dome now patches: the error goes
    expect(r.info().error).toBeNull();
  });
});

// ---------------------------------------------------------------- the disc

describe('sunset: the disc', () => {
  it('the sun disc program in use carries [skydetail, sunset] and dwSunsetTint = colours.tint; S 0 at noon', () => {
    const draw = programSim();
    const r = rig({ t: 0.88, group: 'Clear', sunMaterial: 'lambert' });
    r.frame();
    const m = r.sunMesh.material as THREE.Material;
    expect(skyLayerIds(m)).toEqual(['skydetail', 'sunset']);
    expect(m.customProgramCacheKey().endsWith(SKYDETAIL_DISC_KEY + SUNSET_DISC_KEY)).toBe(true);
    const u = draw(m);
    expect(u.dwSunsetTint).toBe(sunsetUniformsOf(m).dwSunsetTint);
    expect(u.dwSunsetS.value).toBeGreaterThan(0.9);
    const want = createSunsetColours();
    const sun = sunsetSun(r.env, VIEWER, createSunsetSun());
    deriveSunsetColours({ sun: r.sunLight.color, fog: r.fog, ambient: r.amb.color }, sunsetStrength(sun.elevationDeg), want);
    expect(u.dwSunsetTint.value.equals(want.tint)).toBe(true);
    expect(want.tint.r + want.tint.g + want.tint.b).toBeLessThan(3);   // control: a real tint, not white
    expect(Math.max(u.dwSunsetTint.value.r, u.dwSunsetTint.value.g, u.dwSunsetTint.value.b)).toBeCloseTo(1, 9);   // a tint only darkens
    // The dome keeps its own key, and the report counts both kinds.
    expect(r.dome.mats[0].customProgramCacheKey().endsWith(SUNSET_DOME_KEY)).toBe(true);
    expect(r.info()).toMatchObject({ domes: 2, suns: 1 });
    r.st.t = 0.5; r.frame();
    expect(u.dwSunsetS.value).toBe(0);
    // The probe switch and the sealed state reach the disc too.
    r.st.t = 0.88; r.debug.set(SUNSET_DEBUG_PROBE, true); r.frame();
    expect(u.dwSunsetProbe.value).toBe(1);
    r.st.sealed = true; r.frame();
    expect(u.dwSunsetS.value).toBe(0);
  });

  it('disc patch: the multiply sits behind dwSunsetS > 0.0 after colorspace_fragment; the dome kind is unchanged', () => {
    const fs = compileWith(skyMaterial(dataTex(8, 8), { additive: true })).fragmentShader;
    const out = patchSunsetFragment(fs, 'disc');
    const branch = out.indexOf('if ( dwSunsetS > 0.0 )');
    expect(branch).toBeGreaterThan(out.indexOf('#include <colorspace_fragment>'));
    expect(branch).toBeLessThan(out.indexOf('#include <fog_fragment>'));
    const mul = out.indexOf('gl_FragColor.rgb *= mix( vec3( 1.0 ), dwSunsetTint, dwSunsetS );');
    expect(mul).toBeGreaterThan(branch);
    const probe = out.indexOf('if ( dwSunsetProbe > 0.5 )');
    expect(probe).toBeGreaterThan(mul);
    expect(probe).toBeLessThan(out.indexOf('#include <fog_fragment>'));
    expect(out).toContain('uniform vec3 dwSunsetTint;');
    expect(out.indexOf(SUNSET_PATCH_MARK)).toBeLessThan(out.indexOf('void main() {'));
    expect(out.split(SUNSET_PATCH_MARK).length).toBe(2);
    expect(patchSunsetFragment(out, 'disc')).toBe(out);
    expect(() => patchSunsetFragment(fs.replace('#include <colorspace_fragment>', ''), 'disc')).toThrow(/colorspace_fragment/);
    // The dome kind carries no tint multiply and no tint uniform.
    const dome = patchSunsetFragment(fs, 'dome');
    expect(dome).not.toContain('dwSunsetTint');
    expect(dome).not.toContain('gl_FragColor.rgb *=');
    expect(dome).toContain('dwSunsetBelt');
    expect(out).not.toContain('dwSunsetBelt');
  });

  it('Classic restores the sun material exactly when skydetail is off too (snapshot equal)', () => {
    for (const skydetail of [false, true]) {
      const draw = programSim();
      const r = rig({ t: 0.88, sunMaterial: 'lambert', skydetail });
      const m = r.sunMesh.material as SkyMat;
      const pristine = snapshot(m);
      r.frame();
      expect(skyLayerIds(m)).toEqual(skydetail ? ['skydetail', 'sunset'] : ['sunset']);
      expect(draw(m).dwSunsetS.value).toBeGreaterThan(0.9);
      r.ctrl.setPreset('classic');
      expect(skyLayerIds(m)).toEqual([]);
      expect(snapshot(m)).toEqual(pristine);
      expect(sunsetUniformsOf(m).dwSunsetS.value).toBe(0);
      expect(draw(m).dwSunsetS).toBeUndefined();
      expect(r.feature().patched).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------- report and frame hygiene

describe('sunset: report and hygiene (Task 4 review minors)', () => {
  it('M2: a frame whose effects say sunset off zeroes the live uniforms instead of leaving the last values', () => {
    const draw = programSim();
    const r = rig({ t: 0.88 });
    r.frame();
    const u = draw(r.dome.mats[0]);
    expect(u.dwSunsetS.value).toBeGreaterThan(0.9);
    r.frame({ ...r.ctrl.get().effects, sunset: false });
    expect(u.dwSunsetS.value).toBe(0);
    expect(r.info().lastReason).toBe('off');
    r.frame();
    expect(u.dwSunsetS.value).toBeGreaterThan(0.9);
  });

  it('M3: the report says override when the override factor zeroes a positive S; day at noon stays day', () => {
    const r = rig({ t: 0.88 });
    r.st.override = true; r.st.transition = 1; r.frame();
    expect(r.info().lastReason).toBe('override');
    expect(r.info().s as number).toBeGreaterThan(0.9);
    expect(r.info().effective).toBe(0);
    r.st.transition = 0.5; r.frame();
    expect(r.info().lastReason).toBe('drawn');
    r.st.t = 0.5; r.st.transition = 1; r.frame();
    expect(r.info().lastReason).toBe('day');
  });

  it('M4: the reported elevation resets to -90 while sealed and resumes the sun value after; the error clears after a patch applies', () => {
    const r = rig({ t: 0.88 });
    r.frame();
    const el = r.info().elevationDeg as number;
    expect(el).toBeLessThan(0);
    r.st.sealed = true; r.frame();
    expect(r.info().lastReason).toBe('sealed');
    expect(r.info().elevationDeg).toBe(-90);
    r.st.sealed = false; r.frame();
    expect(r.info().elevationDeg).toBeCloseTo(el, 9);
    // A failed patch records the error; the next successful compile clears it.
    const m = r.dome.mats[0];
    const bad = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: THREE.ShaderLib.lambert.vertexShader, fragmentShader: THREE.ShaderLib.lambert.fragmentShader.replace('#include <colorspace_fragment>', '') };
    m.onBeforeCompile(bad as never, null as never);
    expect(r.info().error).toMatch(/colorspace_fragment/);
    compileWith(m);
    expect(r.info().error).toBeNull();
  });
});

// ---------------------------------------------------------------- clouds

const cloudFragment = (r: Rig): string => compileWith(r.cloudMat).fragmentShader;

describe('sunset: clouds', () => {
  it('consumer: with sunset and clouds on at 0.88, the cloud program in use carries dwCloudGlowS = S x override (no W) and the live tints', () => {
    const draw = programSim();
    const r = rig({ t: 0.88, group: 'Clear', clouds: true });
    r.frame();
    const u = draw(r.cloudMat);
    expect(u.dwCloudGlowS).toBe(cloudUniformsOf(r.cloudMat).dwCloudGlowS);
    expect(u.dwCloudGlowS.value).toBeGreaterThan(0.9);
    expect(u.dwCloudGlowS.value).toBeCloseTo(r.feature().last.s, 9);   // S x override, NOT x W
    const sun = sunsetSun(r.env, VIEWER, createSunsetSun());
    const want = createSunsetColours();
    deriveSunsetColours({ sun: r.sunLight.color, fog: r.fog, ambient: r.amb.color }, sunsetStrength(sun.elevationDeg), want);
    // The cloud term multiplies the LINEAR diffuse colour (before colorspace_fragment): the tints arrive converted from display space.
    const lin = (c: THREE.Color): THREE.Color => c.clone().convertSRGBToLinear();
    expect((u.dwCloudGlow.value as THREE.Color).equals(lin(want.tint))).toBe(true);
    expect((u.dwCloudUpper.value as THREE.Color).equals(lin(want.upperTint))).toBe(true);
    expect((u.dwCloudGlow.value as THREE.Color).equals(want.tint)).toBe(false);   // fails if the conversion is removed
    const sum = (c: THREE.Color): number => c.r + c.g + c.b;
    expect(sum(u.dwCloudGlow.value as THREE.Color)).toBeLessThan(sum(want.tint));
    expect(want.tint.r + want.tint.g + want.tint.b).toBeGreaterThan(0);
    expect((u.dwCloudGlowAz.value as THREE.Vector3).toArray()).toEqual(sun.azimuth.toArray());
    expect(r.info().cloudMaterials).toBe(1);
    expect(r.info().cloudGlowS).toBe(u.dwCloudGlowS.value);
    // Read every frame, not cached: the uniform is linear and want.tint display-space, so compare against the value before the change.
    const prev = (u.dwCloudGlow.value as THREE.Color).clone();
    r.sunLight.color.setRGB(1, 0.5, 0.5); r.frame();
    deriveSunsetColours({ sun: r.sunLight.color, fog: r.fog, ambient: r.amb.color }, sunsetStrength(sun.elevationDeg), want);
    expect((u.dwCloudGlow.value as THREE.Color).equals(prev)).toBe(false);
    expect((u.dwCloudGlow.value as THREE.Color).equals(lin(want.tint))).toBe(true);
  });

  it('overcast: on Cloudy the cloud glow keeps full S while the dome takes S x 0.35 (spec: clouds still carry the colour)', () => {
    const draw = programSim();
    const r = rig({ t: 0.88, group: 'Clear', clouds: true });
    r.frame();
    const uc = draw(r.cloudMat);
    const ud = draw(r.dome.mats[0]);
    const clearCloud = uc.dwCloudGlowS.value as number;
    const clearDome = ud.dwSunsetS.value as number;
    expect(clearCloud).toBeGreaterThan(0.9);
    expect(clearCloud).toBeCloseTo(clearDome, 9);
    r.st.name = 'Cloudy'; r.frame();
    expect(uc.dwCloudGlowS.value).toBeCloseTo(clearCloud, 9);
    expect(ud.dwSunsetS.value).toBeCloseTo(clearDome * 0.35, 9);
    r.st.name = 'Rainy'; r.frame();
    expect(uc.dwCloudGlowS.value).toBeCloseTo(clearCloud, 9);
    // The override factor still applies to the clouds (half way: x0.5).
    r.st.override = true; r.st.transition = 0.5; r.frame();
    expect(uc.dwCloudGlowS.value).toBeCloseTo(clearCloud * 0.5, 9);
  });

  it('sunset off (clouds on): dwCloudGlowS 0 on every cloud material it wrote; clouds off (sunset on): no cloud patch, no error', () => {
    const draw = programSim();
    const r = rig({ t: 0.88, clouds: true });
    r.frame();
    const u = draw(r.cloudMat);
    expect(u.dwCloudGlowS.value).toBeGreaterThan(0.9);
    // A frame whose effects say sunset off.
    r.frame({ ...r.ctrl.get().effects, sunset: false });
    expect(u.dwCloudGlowS.value).toBe(0);
    r.frame();
    expect(u.dwCloudGlowS.value).toBeGreaterThan(0.9);
    // The override turning the effect off clears it too, and the cloud layer itself stays patched.
    r.ctrl.setEffects({ sunset: false });
    expect(u.dwCloudGlowS.value).toBe(0);
    expect(r.cloudMat.customProgramCacheKey()).toContain('|dwClouds');
    r.ctrl.setEffects({ sunset: true });
    r.frame();
    expect(u.dwCloudGlowS.value).toBeGreaterThan(0.9);
    // Clouds off, sunset on: the cloud material carries no patch, the sunset report has no error, the dome is still patched.
    r.ctrl.setEffects({ clouds: false });
    r.frame();
    expect(cloudUniformsOf(r.cloudMat).dwCloudGlowS.value).toBe(0);
    expect(r.cloudMat.customProgramCacheKey()).not.toContain('|dwClouds');
    expect(compileWith(r.cloudMat).fragmentShader).not.toContain('dwCloudGlowS');
    expect(r.info().error).toBeNull();
    expect(r.info().cloudMaterials).toBe(0);
    expect(r.info().lastReason).toBe('drawn');
    expect(skyLayerIds(r.dome.mats[0])).toContain('sunset');
  });

  it('cloud patch: the glow branch sits inside dwCloudOn > 0.5 behind dwCloudGlowS > 0.0; dwCloudGlowSide evaluates to sunsetSide (glslEval)', () => {
    const r = rig({ t: 0.88, clouds: true });
    r.frame();
    const fs = cloudFragment(r);
    const on = fs.indexOf('if ( dwCloudOn > 0.5 ) {\n\t\tfloat dwMu');
    const glow = fs.indexOf('if ( dwCloudGlowS > 0.0 ) {');
    const scatter = fs.indexOf('diffuseColor.rgb *= 1.0 +');
    const opaque = fs.indexOf('gl_FragColor.rgb = vec3( 1.0, 0.0, 1.0 )');
    expect(on).toBeGreaterThan(0);
    expect(scatter).toBeGreaterThan(on);
    expect(glow).toBeGreaterThan(scatter);                // after the scatter line
    expect(glow).toBeLessThan(opaque);
    // Brace depth from the dwCloudOn block start: the glow branch opens and closes while that block is still open.
    let depth = 0;
    let glowOpenDepth = -1, glowClosed = false, onClosed = false;
    for (let i = on; i < fs.length && !onClosed; i++) {
      if (i === glow) glowOpenDepth = depth;
      const ch = fs[i];
      if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (glowOpenDepth >= 0 && !glowClosed && depth === glowOpenDepth) glowClosed = true;
        else if (depth === 0) onClosed = true;
      }
    }
    expect(glowOpenDepth).toBe(1);   // one level inside the dwCloudOn block
    expect(glowClosed).toBe(true);
    expect(onClosed).toBe(true);
    const glowBody = fs.slice(glow, fs.indexOf('}', fs.indexOf('diffuseColor.rgb *= mix( vec3( 1.0 ), dwCgTint', glow)));
    expect(glowBody).toContain('dwCloudGlowSide(');
    // Exactly one glow branch, one multiply of the cloud colour by the tint, and the probe still comes last.
    expect(fs.split('if ( dwCloudGlowS > 0.0 )')).toHaveLength(2);
    // The helper the branch calls is the shipped text, evaluated against the TS mirror.
    const side = /float dwCloudGlowSide\( float x \) \{[^}]*\}/.exec(fs);
    expect(side).not.toBeNull();
    const fn = glslFunction(side![0]);
    for (const c of [-1, -0.5, 0, 0.34, 0.5, 0.94, 1]) expect(Math.abs((fn(c) as number) - sunsetSide(c))).toBeLessThan(1e-6);
    // The uniforms the branch reads are declared by the patch.
    for (const name of ['dwCloudGlowS', 'dwCloudGlow', 'dwCloudUpper', 'dwCloudGlowAz']) expect(fs).toMatch(new RegExp(`uniform (float|vec3) ${name};`));
  });

  it('noon: dwCloudGlowS exactly 0', () => {
    const draw = programSim();
    const r = rig({ t: 0.88, clouds: true });
    r.frame();
    const u = draw(r.cloudMat);
    expect(u.dwCloudGlowS.value).toBeGreaterThan(0.9);
    r.st.t = 0.5; r.frame();
    expect(u.dwCloudGlowS.value).toBe(0);
    r.st.t = 0.02; r.frame();
    expect(u.dwCloudGlowS.value).toBe(0);
    r.st.t = 0.88; r.frame();
    expect(u.dwCloudGlowS.value).toBeGreaterThan(0.9);
  });

  it('environs override at transition 1 and sealed: dwCloudGlowS 0', () => {
    const draw = programSim();
    const r = rig({ t: 0.88, clouds: true });
    r.frame();
    const u = draw(r.cloudMat);
    const full = u.dwCloudGlowS.value as number;
    r.st.override = true; r.st.transition = 1; r.frame();
    expect(r.info().lastReason).toBe('override');
    expect(u.dwCloudGlowS.value).toBe(0);
    r.st.transition = 1.2; r.frame();
    expect(u.dwCloudGlowS.value).toBe(0);
    r.st.override = false; r.frame();
    expect(u.dwCloudGlowS.value).toBeCloseTo(full, 9);
    r.st.sealed = true; r.frame();
    expect(r.info().lastReason).toBe('sealed');
    expect(u.dwCloudGlowS.value).toBe(0);
    r.st.sealed = false; r.frame();
    expect(u.dwCloudGlowS.value).toBeCloseTo(full, 9);
  });

  it('a day-group rebuild: the old cloud material is zeroed and forgotten, the new one is driven', () => {
    const r = rig({ t: 0.88, clouds: true });
    r.frame();
    const old = cloudUniformsOf(r.cloudMat);
    expect(old.dwCloudGlowS.value).toBeGreaterThan(0.9);
    const fresh = skyMaterial(dataTex(256, 256));
    const pivot = new THREE.Group();
    pivot.userData.skyCloud = true;
    pivot.add(new THREE.Mesh(new THREE.BufferGeometry(), fresh));
    r.group.children.find((c) => c.userData.skyCloud === true)!.removeFromParent();
    r.group.add(pivot);
    r.frame();
    expect(old.dwCloudGlowS.value).toBe(0);
    expect(cloudUniformsOf(fresh).dwCloudGlowS.value).toBeGreaterThan(0.9);
    expect(r.info().cloudMaterials).toBe(1);
  });

  it('cloud glow writes allocate nothing per frame after the first', () => {
    const r = rig({ t: 0.88, clouds: true });
    r.frame(); r.frame();
    expect(mathObjectsMadeBy(() => { for (let i = 0; i < 5; i++) r.frame(); })).toEqual({ vector3: 0, color: 0, matrix4: 0 });
  });
});

// ---------------------------------------------------------------- allocation

describe('sunset: per-frame cost', () => {
  it('allocates nothing per frame after the first (mathObjectsMadeBy)', () => {
    const r = rig({ t: 0.88 });
    r.frame();
    r.frame();
    expect(mathObjectsMadeBy(() => { for (let i = 0; i < 5; i++) r.frame(); })).toEqual({ vector3: 0, color: 0, matrix4: 0 });
    // Noon (no glow) allocates nothing either.
    r.st.t = 0.5; r.frame();
    expect(mathObjectsMadeBy(() => { for (let i = 0; i < 5; i++) r.frame(); })).toEqual({ vector3: 0, color: 0, matrix4: 0 });
  });
});
