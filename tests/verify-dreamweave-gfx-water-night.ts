/**
 * Enhanced water: the night look (water/patch.ts GLSL_WA_FRESNEL_MIX; the CPU night weight dwWaNight, uniforms.ts
 * waterNightness; gfx debug values waterNightBody, waterReflCap, waterNightReflBoost). By day (dwWaNight 0) the mix is
 * the one before the night look exactly; at night it takes the shipped option 6 values; indoors, sealed or with no sun
 * the night weight is 0; the tier 1 (Low) text names none of it; the values reach the singletons through gfxDebug.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { installEnhancedGraphics, GFX_DEBUG_TOOLS, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { GfxDebugRegistry } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
import { WATER_NIGHT_UNIFORMS } from '../packages/renderer/src/dreamweave/gfx/water/contract.js';
import { GLSL_WA_FRESNEL_MIX, waterFragmentPars } from '../packages/renderer/src/dreamweave/gfx/water/patch.js';
import {
  WATER_NIGHT_DEFAULTS, WATER_NIGHT_SUN_Y, waterNightness, waterUniforms, waterUniformsOff, writeWaterFrameUniforms, type WaterFrameInputsMut,
} from '../packages/renderer/src/dreamweave/gfx/water/uniforms.js';
import { createWaterInstaller, WATER_NIGHT_VALUES } from '../packages/renderer/src/dreamweave/gfx/water/index.js';
import { WATER_FRESNEL_MAX } from '../packages/renderer/src/dreamweave/gfx/water/constants.js';
import { WATER_DEBUG_INFO } from '../packages/renderer/src/dreamweave/gfx/water/contract.js';
import { glslFunction, type GVal } from './_harness/glslEval.ts';

const DEG = Math.PI / 180;
const names: Record<string, GVal> = { dwWaNight: 0, dwWaNightBody: 0.35, dwWaReflCap: WATER_FRESNEL_MAX, dwWaNightReflBoost: 0.35 };
const fresnelMix = glslFunction(GLSL_WA_FRESNEL_MIX, { names });
/** The tier 1 expression, as the shader had it before the night look. */
const todayMix = glslFunction(`vec3 m( vec3 d, vec3 refl, float s ) { return mix( d, refl, min( s, 0.3 ) ); }`);
const shipped = (): void => { names.dwWaNight = 0; names.dwWaNightBody = 0.35; names.dwWaReflCap = WATER_FRESNEL_MAX; names.dwWaNightReflBoost = 0.35; };
const D = [0.1, 0.25, 0.71], REFL = [0.62, 0.33, 0.05];

/** A sun pitched `deg` above the horizon, heading east (x and y differ, so a component mix-up shows). */
function sunAt(deg: number): THREE.DirectionalLight {
  const s = new THREE.DirectionalLight(0xffffff, 0.25);
  s.position.set(Math.cos(deg * DEG) * 200, Math.sin(deg * DEG) * 200, 0);
  return s;
}
function inputs(o: Partial<WaterFrameInputsMut>): WaterFrameInputsMut {
  return { time: 0, activeLevel: 2, cameraX: 0, cameraY: 0, cameraZ: 0, sky: null, sun: null, skyObjects: null, indoors: false, ...o };
}

describe('water night look: the night weight (CPU)', () => {
  it('1 at the DAT night sun (pitch 0.9 deg), 0 from the first dawn key (pitch 10 deg) up, smooth between', () => {
    expect([...WATER_NIGHT_SUN_Y]).toEqual([Math.sin(DEG), Math.sin(10 * DEG)]);
    expect([waterNightness(Math.sin(0.9 * DEG)), waterNightness(-0.3), waterNightness(Math.sin(10 * DEG)), waterNightness(Math.sin(20 * DEG)), waterNightness(1)]).toEqual([1, 1, 0, 0, 0]);
    expect(waterNightness(Math.sin(5.5 * DEG))).toBeCloseTo(0.5, 1);
  });

  it('writeWaterFrameUniforms writes it from the sun\'s elevation; 0 indoors, in a sealed interior (indoors) and with no sun; off is 0', () => {
    const u = waterUniforms;
    try {
      writeWaterFrameUniforms(inputs({ sun: sunAt(0.9) }));
      expect(u.dwWaNight.value).toBe(1);
      writeWaterFrameUniforms(inputs({ sun: sunAt(45) }));
      expect(u.dwWaNight.value).toBe(0);
      writeWaterFrameUniforms(inputs({ sun: sunAt(5.5) }));
      expect(u.dwWaNight.value).toBeCloseTo(waterNightness(Math.sin(5.5 * DEG)), 9);
      writeWaterFrameUniforms(inputs({ sun: sunAt(0.9) }));
      writeWaterFrameUniforms(inputs({ sun: sunAt(0.9), indoors: true }));
      expect(u.dwWaNight.value).toBe(0);
      writeWaterFrameUniforms(inputs({ sun: sunAt(0.9) }));
      writeWaterFrameUniforms(inputs({ sun: null }));
      expect(u.dwWaNight.value).toBe(0);
      writeWaterFrameUniforms(inputs({ sun: sunAt(0.9) }));
      waterUniformsOff();
      expect(u.dwWaNight.value).toBe(0);
    } finally { waterUniformsOff(); }
  });
});

describe('water night look: the GLSL', () => {
  it('by day (dwWaNight 0) the mix is the one before the night look exactly, at the shipped values, for every Fresnel weight', () => {
    shipped();
    expect({ ...WATER_NIGHT_DEFAULTS }).toEqual({ dwWaNightBody: 0.35, dwWaReflCap: 0.3, dwWaNightReflBoost: 0.35 });
    expect([waterUniforms.dwWaNightBody.value, waterUniforms.dwWaReflCap.value, waterUniforms.dwWaNightReflBoost.value, waterUniforms.dwWaNight.value]).toEqual([0.35, 0.3, 0.35, 0]);
    for (const s of [0.02, 0.1, 0.29, 0.3, 0.31, 0.7, 1]) expect(fresnelMix(D, REFL, s), String(s)).toEqual(todayMix(D, REFL, s));
  });

  it('at full night the body is 0.35 of itself and the cap 0.65; half night is between', () => {
    shipped();
    names.dwWaNight = 1;
    try {
      const cap = 0.3 + 0.35;
      for (const s of [0.1, 0.5, 0.9]) {
        const fr = Math.min(s, cap);
        expect((fresnelMix(D, REFL, s) as number[]).map((v) => +v.toFixed(12)), String(s)).toEqual(D.map((x, i) => +(x * 0.35 * (1 - fr) + REFL[i] * fr).toFixed(12)));
      }
      names.dwWaNight = 0.5;
      const fr = Math.min(0.9, 0.3 + 0.35 * 0.5), body = 1 - 0.65 * 0.5;
      expect((fresnelMix(D, REFL, 0.9) as number[]).map((v) => +v.toFixed(12))).toEqual(D.map((x, i) => +(x * body * (1 - fr) + REFL[i] * fr).toFixed(12)));
    } finally { shipped(); }
  });

  it('tiers 2 and 3 declare the night uniforms once and call the mix; tier 1 (Low) names none of it', () => {
    expect(WATER_NIGHT_UNIFORMS).toEqual({ dwWaNight: 'float', dwWaNightBody: 'float', dwWaReflCap: 'float', dwWaNightReflBoost: 'float' });
    for (const tier of [2, 3] as const) {
      const pars = waterFragmentPars(tier);
      for (const [n, t] of Object.entries(WATER_NIGHT_UNIFORMS)) expect(pars.split(`uniform ${t} ${n};`).length - 1, n).toBe(1);
      expect(pars.split(GLSL_WA_FRESNEL_MIX).length - 1).toBe(1);
      expect(pars.split('\tvec3 dl2 = dwWaFresnelMix( d, refl, dwWaSchlick( dot( N, V ) ) ) + pow(').length - 1).toBe(1);
      expect(pars).not.toContain('vec3 dl2 = mix( d, refl, fr ) +');
    }
    const low = waterFragmentPars(1);
    expect(low).not.toMatch(/dwWaNight|dwWaReflCap|dwWaFresnelMix/);
    expect(low).toContain('float fr = min( dwWaSchlick( dot( N, V ) ), 0.3 );\n\tvec3 dl2 = mix( d, refl, fr ) + pow(');
  });
});

function fakeController(chosen: GfxPreset) {
  const fx = (p: GfxPreset) => (p === 'classic' ? NO_EFFECTS : presetEffects(p));
  let state: GfxState = { chosen, active: chosen, effects: fx(chosen), chosenEffects: fx(chosen) };
  const subs = new Set<(s: GfxState) => void>();
  const set = (s: GfxState) => { state = s; for (const g of [...subs]) g(state); };
  const ctrl: GfxController = {
    get: () => state,
    subscribe: (g) => { subs.add(g); return () => { subs.delete(g); }; },
    setPreset: (p) => set({ chosen: p, active: p, effects: fx(p), chosenEffects: fx(p) }),
    setEffects: (patch) => set({ ...state, effects: { ...state.effects, ...patch }, chosenEffects: { ...state.chosenEffects, ...patch } }),
    shed: () => false,
    restore: () => false,
  };
  return ctrl;
}

describe('water night look: the debug values', () => {
  it('gfxDebug.set takes a number for each value (clamped to 0..1), refuses a boolean or a non-finite number, and info reports them', () => {
    const host = { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null } as GfxSceneHost;
    const ctrl = fakeController('classic');
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: host, controller: ctrl, setShaderExtension: () => {}, features: [createWaterInstaller()], debugBag: bag });
    const u = waterUniforms;
    try {
      const debug = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
      expect(WATER_NIGHT_VALUES).toEqual({ body: 'waterNightBody', cap: 'waterReflCap', boost: 'waterNightReflBoost' });
      expect([debug.set('waterNightBody', 0.3), debug.set('waterReflCap', 0.55), debug.set('waterNightReflBoost', 0.4)]).toEqual([true, true, true]);
      expect([u.dwWaNightBody.value, u.dwWaReflCap.value, u.dwWaNightReflBoost.value]).toEqual([0.3, 0.55, 0.4]);
      expect((debug.info()[WATER_DEBUG_INFO] as { night: unknown }).night).toEqual({ body: 0.3, cap: 0.55, boost: 0.4 });
      expect([debug.set('waterNightBody', true), debug.set('waterNightBody', Number.NaN), debug.set('waterReflCap', Number.POSITIVE_INFINITY)]).toEqual([false, false, false]);
      expect([u.dwWaNightBody.value, u.dwWaReflCap.value]).toEqual([0.3, 0.55]);
      debug.set('waterNightBody', 1.7); debug.set('waterReflCap', -0.2); debug.set('waterNightReflBoost', 2);
      expect([u.dwWaNightBody.value, u.dwWaReflCap.value, u.dwWaNightReflBoost.value]).toEqual([1, 0, 1]);
      // Uniforms only: a Classic round trip keeps them (the singletons), and the values compile nothing.
      ctrl.setPreset('high'); ctrl.setPreset('classic'); ctrl.setPreset('medium');
      expect([u.dwWaNightBody.value, u.dwWaReflCap.value, u.dwWaNightReflBoost.value]).toEqual([1, 0, 1]);
    } finally {
      inst.uninstall();
      u.dwWaNightBody.value = WATER_NIGHT_DEFAULTS.dwWaNightBody; u.dwWaReflCap.value = WATER_NIGHT_DEFAULTS.dwWaReflCap; u.dwWaNightReflBoost.value = WATER_NIGHT_DEFAULTS.dwWaNightReflBoost;
    }
  });

  it('GfxDebugRegistry: a value and a switch share one namespace; each refuses the other kind', () => {
    const d = new GfxDebugRegistry();
    const got: unknown[] = [];
    d.addValue('lookValue', (v) => got.push(['v', v]));
    d.addSwitch('lookSwitch', (on) => got.push(['s', on]));
    expect(() => d.addSwitch('lookValue', () => {})).toThrow(/duplicate/);
    expect(() => d.addValue('lookSwitch', () => {})).toThrow(/duplicate/);
    expect(() => d.addValue('Bad name', () => {})).toThrow(/bad/);
    expect([d.set('lookValue', 0.25), d.set('lookValue', false), d.set('lookSwitch', 1), d.set('lookSwitch', 0), d.set('lookSwitch', true), d.set('nope', 1)])
      .toEqual([true, false, false, false, true, false]); // a number to a boolean switch is refused, never read as off
    expect(got).toEqual([['v', 0.25], ['s', true]]);
    expect(d.valueNames).toEqual(['lookValue']);
  });
});
