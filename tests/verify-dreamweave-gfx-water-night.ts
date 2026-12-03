/**
 * Enhanced water: the night look's tunables (water/patch.ts GLSL_WA_NIGHTNESS, GLSL_WA_BODY_SCALE, GLSL_WA_REFL_CAP,
 * GLSL_WA_NIGHT_MIX; gfx debug values waterNightBody, waterReflCap, waterNightReflBoost). The shipped values reproduce
 * today's Fresnel mix exactly; the tier 1 (Low) text names none of it; the values reach the singletons through gfxDebug.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { installEnhancedGraphics, GFX_DEBUG_TOOLS, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { GfxDebugRegistry } from '../packages/renderer/src/dreamweave/gfx/runtime.js';
import { WATER_NIGHT_UNIFORMS } from '../packages/renderer/src/dreamweave/gfx/water/contract.js';
import {
  GLSL_WA_BODY_SCALE, GLSL_WA_NIGHT_MIX, GLSL_WA_NIGHTNESS, GLSL_WA_REFL_CAP, WATER_NIGHT_SUN_Y, waterFragmentPars,
} from '../packages/renderer/src/dreamweave/gfx/water/patch.js';
import { WATER_NIGHT_DEFAULTS, waterUniforms } from '../packages/renderer/src/dreamweave/gfx/water/uniforms.js';
import { createWaterInstaller, WATER_NIGHT_VALUES } from '../packages/renderer/src/dreamweave/gfx/water/index.js';
import { WATER_FRESNEL_MAX } from '../packages/renderer/src/dreamweave/gfx/water/constants.js';
import { WATER_DEBUG_INFO } from '../packages/renderer/src/dreamweave/gfx/water/contract.js';
import { glslFunction, type GVal } from './_harness/glslEval.ts';

const DEG = Math.PI / 180;
const names: Record<string, GVal> = { dwWaNightBody: 1, dwWaReflCap: WATER_FRESNEL_MAX, dwWaNightReflBoost: 0 };
const nightness = glslFunction(GLSL_WA_NIGHTNESS);
const bodyScale = glslFunction(GLSL_WA_BODY_SCALE, { names });
const capAt = glslFunction(GLSL_WA_REFL_CAP, { names });
/** GLSL_WA_NIGHT_MIX's statements as one function (the trailing `+` and its glint are the shader's, not the mix's). */
const nightMix = glslFunction(`vec3 m( vec3 d, vec3 refl, float s, float sunY ) {
	float dwWaN = dwWaNightness( sunY );
	float fr = min( s, dwWaReflCapAt( dwWaN ) );
	return mix( d * dwWaBodyScale( dwWaN ), refl, fr );
}`, { names, fns: { dwWaNightness: (y) => nightness(y), dwWaBodyScale: (n) => bodyScale(n), dwWaReflCapAt: (n) => capAt(n) } });
const todayMix = glslFunction(`vec3 m( vec3 d, vec3 refl, float s ) { return mix( d, refl, min( s, 0.3 ) ); }`);
const reset = (): void => { names.dwWaNightBody = 1; names.dwWaReflCap = WATER_FRESNEL_MAX; names.dwWaNightReflBoost = 0; };

describe('water night look: the GLSL', () => {
  it('the night signal: 1 at the DAT night sun (pitch 0.9 deg), 0 from the first dawn key (pitch 10 deg) up, smooth between', () => {
    expect(WATER_NIGHT_SUN_Y.map((v) => +v.toFixed(6))).toEqual([+Math.sin(DEG).toFixed(6), +Math.sin(10 * DEG).toFixed(6)]);
    expect([nightness(Math.sin(0.9 * DEG)), nightness(-0.3), nightness(Math.sin(10 * DEG)), nightness(Math.sin(20 * DEG)), nightness(1)]).toEqual([1, 1, 0, 0, 0]);
    const mid = nightness(Math.sin(5 * DEG)) as number;
    expect(mid).toBeGreaterThan(0.3);
    expect(mid).toBeLessThan(0.7);
  });

  it('at the shipped values the mix is today\'s exactly, at every sun height and Fresnel weight', () => {
    reset();
    expect({ ...WATER_NIGHT_DEFAULTS }).toEqual({ dwWaNightBody: 1, dwWaReflCap: 0.3, dwWaNightReflBoost: 0 });
    expect([waterUniforms.dwWaNightBody.value, waterUniforms.dwWaReflCap.value, waterUniforms.dwWaNightReflBoost.value]).toEqual([1, 0.3, 0]);
    const d = [0.1, 0.25, 0.71], refl = [0.62, 0.33, 0.05];
    for (const sunY of [-1, 0, Math.sin(0.9 * DEG), Math.sin(4 * DEG), Math.sin(10 * DEG), 0.5, 1]) {
      for (const s of [0.02, 0.1, 0.29, 0.3, 0.31, 0.7, 1]) expect(nightMix(d, refl, s, sunY), `${sunY} ${s}`).toEqual(todayMix(d, refl, s));
    }
  });

  it('at night the body darkens by waterNightBody and the cap rises by waterNightReflBoost; at noon neither moves', () => {
    names.dwWaNightBody = 0.3; names.dwWaNightReflBoost = 0.4;
    try {
      const night = Math.sin(0.9 * DEG), noon = 1;
      expect([bodyScale(1), bodyScale(0), capAt(1), capAt(0)].map((v) => +(v as number).toFixed(12))).toEqual([0.3, 1, 0.7, 0.3]);
      const d = [0.1, 0.25, 0.71], refl = [0.02, 0.03, 0.05];
      const n = nightMix(d, refl, 0.6, night) as number[];
      // fr = min(0.6, 0.3 + 0.4) = 0.6; body 0.3 d.
      expect(n.map((v) => +v.toFixed(12))).toEqual(d.map((x, i) => +(x * 0.3 * 0.4 + refl[i] * 0.6).toFixed(12)));
      expect(nightMix(d, refl, 0.6, noon)).toEqual(todayMix(d, refl, 0.6));
      names.dwWaReflCap = 0.6; names.dwWaNightReflBoost = 0;
      expect(capAt(0)).toBe(0.6); // the cap itself moves noon too
    } finally { reset(); }
  });

  it('tiers 2 and 3 declare the night uniforms once and use the night mix; tier 1 (Low) names none of it', () => {
    expect(WATER_NIGHT_UNIFORMS).toEqual({ dwWaNightBody: 'float', dwWaReflCap: 'float', dwWaNightReflBoost: 'float' });
    for (const tier of [2, 3] as const) {
      const pars = waterFragmentPars(tier);
      for (const [n, t] of Object.entries(WATER_NIGHT_UNIFORMS)) expect(pars.split(`uniform ${t} ${n};`).length - 1, n).toBe(1);
      for (const g of [GLSL_WA_NIGHTNESS, GLSL_WA_BODY_SCALE, GLSL_WA_REFL_CAP, GLSL_WA_NIGHT_MIX]) expect(pars.split(g).length - 1).toBe(1);
      expect(pars).not.toContain('vec3 dl2 = mix( d, refl, fr ) +');
    }
    const low = waterFragmentPars(1);
    expect(low).not.toMatch(/dwWaNight|dwWaReflCap|dwWaBodyScale/);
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

  it('GfxDebugRegistry: a value and a switch share one namespace; a switch still reads true only for true', () => {
    const d = new GfxDebugRegistry();
    const got: unknown[] = [];
    d.addValue('lookValue', (v) => got.push(['v', v]));
    d.addSwitch('lookSwitch', (on) => got.push(['s', on]));
    expect(() => d.addSwitch('lookValue', () => {})).toThrow(/duplicate/);
    expect(() => d.addValue('lookSwitch', () => {})).toThrow(/duplicate/);
    expect(() => d.addValue('Bad name', () => {})).toThrow(/bad/);
    expect([d.set('lookValue', 0.25), d.set('lookValue', false), d.set('lookSwitch', 1), d.set('lookSwitch', true), d.set('nope', 1)]).toEqual([true, false, true, true, false]);
    expect(got).toEqual([['v', 0.25], ['s', false], ['s', true]]);
    expect(d.valueNames).toEqual(['lookValue']);
  });
});
