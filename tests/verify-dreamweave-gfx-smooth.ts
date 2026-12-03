/**
 * Enhanced Graphics Phase 5 (dreamweave/gfx/smooth): per-pixel lighting on High, with the dungeon pool lights per
 * pixel (P-b) and no crease smoothing (the owner's gate verdict). Every assertion calls the shipped functions
 * (captureGfxGolden compiles each kind and point rule through applyRetailLighting and the installed extension);
 * no source text is read.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as THREE from 'three';
import { captureGfxGolden, type GfxGolden } from './_harness/gfxGolden.ts';
import { glslFunction, type GVal } from './_harness/glslEval.ts';
import { GFX_FEATURES, installEnhancedGraphics, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxEffects, type GfxPreset, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { GfxFrameContext } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import {
  createSmoothStep, installSmooth, pxPoolAdd, pxPoolLight, PX_POOL_EXTRA_MAX_M, PX_POOL_HOLD, PX_POOL_SPREAD, SMOOTH_FRAGMENT, SMOOTH_FRAGMENT_PARS, SMOOTH_KINDS,
  SMOOTH_POOL_FN, SMOOTH_STEP_ID, type PxPoolLight,
} from '../packages/renderer/src/dreamweave/gfx/smooth/index.js';
import {
  ac1999PointLight, applyRetailLighting, pointLightRule, retailDynamicLightDecay, retailHardwarePointLight, retailLightRange, retailStaticLightDecay,
  retailStaticPointLight, setRetailShaderExtension, type Rgb,
} from '../packages/renderer/src/models/RetailLighting.js';
import { createRetailShaderRegistry } from '../packages/renderer/src/dreamweave/gfx/shaderRegistry.js';
import { STEP_ORDER } from '../packages/renderer/src/dreamweave/gfx/uniforms.js';
import { SMOOTH_TABLE } from '../tools/lib/gfx-ab-expect/smooth.ts';

const GOLDEN = JSON.parse(readFileSync(join(__dirname, 'fixtures', 'gfx-wave-b-medium-golden.json'), 'utf8')) as GfxGolden;
const marker = '/* dw:smooth */';

function controller(p: GfxPreset, patch: Partial<GfxEffects> = {}): GfxController {
  const base = p === 'classic' ? NO_EFFECTS : presetEffects(p);
  const effects = { ...base, ...patch };
  const state = { chosen: p, active: p, effects, chosenEffects: effects } as GfxState;
  return { get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false };
}
const host = (): GfxSceneHost => ({ scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), frameHook: null, frameShed: null });
const ctx = (effects: Readonly<GfxEffects>): GfxFrameContext => ({
  renderer: {} as THREE.WebGLRenderer, scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), effects, env: NULL_ENV, frame: 1,
});

/** A small GLSL preprocessor (#if/#ifdef/#ifndef/#elif/#else/#endif, #define/#undef, defined()): the live lines and final defines. */
function preprocess(src: string, defines: Record<string, string>): { lines: string[]; defs: Map<string, string> } {
  const defs = new Map(Object.entries(defines));
  const frames: Array<{ cond: boolean; taken: boolean }> = [];
  const live = () => frames.every((f) => f.cond);
  const evalCond = (expr: string): boolean => {
    let e = expr.replace(/\/\/.*$/, '').replace(/defined\s*\(\s*(\w+)\s*\)|defined\s+(\w+)/g, (_m, a?: string, b?: string) => (defs.has((a ?? b)!) ? '1' : '0'));
    for (let i = 0; i < 4; i++) e = e.replace(/\b[A-Za-z_]\w*\b/g, (id) => (defs.has(id) ? `(${defs.get(id) || '1'})` : '0'));
    return Boolean(new Function(`return (${e});`)());
  };
  const lines: string[] = [];
  for (const raw of src.split('\n')) {
    const t = raw.trim();
    let m: RegExpMatchArray | null;
    if ((m = t.match(/^#\s*(ifdef|ifndef)\s+(\w+)/))) { const d = defs.has(m[2]); const c = live() && (m[1] === 'ifdef' ? d : !d); frames.push({ cond: c, taken: c }); }
    else if ((m = t.match(/^#\s*if\s+(.*)$/))) { const c = live() ? evalCond(m[1]) : false; frames.push({ cond: c, taken: c }); }
    else if ((m = t.match(/^#\s*elif\s+(.*)$/))) { const f = frames.at(-1)!; if (f.taken) f.cond = false; else { f.cond = evalCond(m[1]); f.taken = f.cond; } }
    else if (/^#\s*else\b/.test(t)) { const f = frames.at(-1)!; f.cond = !f.taken; f.taken = true; }
    else if (/^#\s*endif\b/.test(t)) frames.pop();
    else if (!live()) continue;
    else if ((m = t.match(/^#\s*define\s+(\w+)(?:\s+(.*))?$/))) defs.set(m[1], (m[2] ?? '').trim());
    else if ((m = t.match(/^#\s*undef\s+(\w+)/))) defs.delete(m[1]);
    else lines.push(raw);
  }
  return { lines, defs };
}

/** The body of a GLSL function from the live lines (from its declaration to the closing brace at its indent). */
function fnBody(lines: string[], name: string): string {
  const i = lines.findIndex((l) => l.includes(`vec3 ${name}(`));
  if (i < 0) return '';
  const j = lines.findIndex((l, k) => k > i && /^\t}\s*$/.test(l));
  return lines.slice(i, j + 1).join('\n');
}

const HIGH = captureGfxGolden(GFX_FEATURES, 'high');

describe('Phase 5: the step', () => {
  it('one step, id smooth, at STEP_ORDER.smooth, compiled under the smoothing effect, using the direct share, on every kind but cellobject', () => {
    const { step } = createSmoothStep();
    expect([step.id, step.order, step.compile, step.usesDirect, [...step.kinds]]).toEqual([SMOOTH_STEP_ID, STEP_ORDER.smooth, { effect: 'smoothing' }, true, ['landscape', 'object', 'envcell']]);
    expect(SMOOTH_KINDS).not.toContain('cellobject');
    expect(step.needsDirect!(ctx({ ...NO_EFFECTS, smoothing: true }))).toBe(true);
    expect(step.needsDirect!(ctx(presetEffects('medium')))).toBe(false);
  });

  it('installs one step and one frame hook', () => {
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: controller('high'), setShaderExtension: () => {}, features: [installSmooth] });
    expect([inst.shader.ids, inst.pipeline.frameHookIds]).toEqual([['smooth'], ['scaffold', 'smooth']]);
    inst.uninstall();
  });
});

describe('Phase 5: the dwPxOn gate (review F2) and where the uniforms are set (F6a)', () => {
  it('every dwDirL write is inside the dwPxOn gate, so with the gate down dwDirL keeps the vertex share', () => {
    const body = SMOOTH_FRAGMENT.trim();
    expect(body.startsWith('if ( dwPxOn > 0.5 ) {')).toBe(true);
    expect(body.endsWith('}')).toBe(true);
    const inner = body.slice('if ( dwPxOn > 0.5 ) {'.length, -1);
    expect(inner.split('{').length).toBe(inner.split('}').length); // the gate closes at the very end
    expect(SMOOTH_FRAGMENT_PARS.split('\n')[0]).toBe('uniform float dwPxOn;'); // declared in every kind
  });

  it('dwPxOn follows effects.smoothing (shadows alone, or a shed to Medium, keeps it 0) and both uniforms reset after the frame', () => {
    const saved = pointLightRule.value;
    try {
      const s = createSmoothStep();
      const on = s.step.uniforms!.dwPxOn, r99 = s.step.uniforms!.dwPx1999;
      pointLightRule.value = 'software1999';
      expect(s.step.needsDirect!(ctx({ ...NO_EFFECTS, smoothing: true }))).toBe(true);
      expect([on.value, r99.value]).toEqual([1, 1]);
      expect(s.step.needsDirect!(ctx({ ...NO_EFFECTS, shadows: true }))).toBe(false);
      expect(on.value).toBe(0);
      expect(s.step.needsDirect!(ctx(presetEffects('medium')))).toBe(false);
      expect(on.value).toBe(0);
      s.step.needsDirect!(ctx(presetEffects('high')));
      s.reset();
      expect([on.value, r99.value]).toEqual([0, 0]);
    } finally { pointLightRule.value = saved; }
  });

  it('the scaffold hook sets them (it runs first), so a phase hook that throws in before cannot leave them stale', () => {
    const saved = pointLightRule.value;
    const reg = createRetailShaderRegistry();
    const thrower = (rt: Parameters<typeof installSmooth>[0]) => { rt.pipeline.addFrameHook({ id: 'boom', before: () => { throw new Error('boom'); } }); };
    const inst = installEnhancedGraphics({ sceneManager: host(), controller: controller('high'), setShaderExtension: () => {}, registry: reg, features: [thrower, installSmooth] });
    try {
      setRetailShaderExtension(reg.extension(), reg.cacheKey());
      const mat = applyRetailLighting(new THREE.MeshLambertMaterial(), 'envcell');
      const shader = { uniforms: {} as Record<string, THREE.IUniform>, vertexShader: THREE.ShaderLib.lambert.vertexShader, fragmentShader: THREE.ShaderLib.lambert.fragmentShader };
      mat.onBeforeCompile(shader as never, null as never);
      pointLightRule.value = 'software1999';
      // Only the scaffold's before runs (as when 'boom' throws right after it): the step's uniforms are already set.
      reg.updateScaffold(ctx(presetEffects('high')));
      expect([shader.uniforms.dwPxOn.value, shader.uniforms.dwPx1999.value, reg.scaffold.dwDirectOn.value]).toEqual([1, 1, 1]);
      reg.updateScaffold(ctx(presetEffects('medium'))); // a shed: the program keeps the step, the gate drops
      expect([shader.uniforms.dwPxOn.value, reg.scaffold.dwDirectOn.value]).toEqual([0, 0]);
    } finally {
      pointLightRule.value = saved;
      setRetailShaderExtension(null);
      inst.uninstall();
    }
  });
});

describe('Phase 5: what compiles', () => {
  it('Medium is still the Wave B golden with every feature installed (the step does not compile)', () => {
    // Far haze compiles its own step from Low (verify-dreamweave-gfx-seam.ts pins that delta); compare without it.
    const got = captureGfxGolden(GFX_FEATURES, 'medium', { haze: false });
    expect(got.extensionKey).toBe(GOLDEN.extensionKey);
    for (const k of Object.keys(GOLDEN.medium)) {
      expect([k, got.medium[k].vertexShader === GOLDEN.medium[k].vertexShader, got.medium[k].fragmentShader === GOLDEN.medium[k].fragmentShader, got.medium[k].cacheKey]).toEqual([k, true, true, GOLDEN.medium[k].cacheKey]);
    }
  });

  it('High compiles the step (the key lists smooth); Medium with smoothing chosen as an override compiles it too', () => {
    expect(HIGH.extensionKey).toContain('smooth');
    expect(captureGfxGolden(GFX_FEATURES, 'medium').extensionKey).not.toContain('smooth');
    const reg = installEnhancedGraphics({ sceneManager: host(), controller: controller('medium', { smoothing: true }), setShaderExtension: () => {} });
    expect(reg.shader.compiledIds).toContain('smooth');
    reg.uninstall();
  });

  it('on High the step is in landscape, object and envcell programs, and cellobject is exactly Medium (Gouraud)', () => {
    for (const rule of ['d3d', 'software1999']) {
      for (const kind of ['landscape', 'object', 'envcell']) expect([kind, rule, HIGH.medium[`${kind}|${rule}`].fragmentShader.includes(marker)]).toEqual([kind, rule, true]);
      const cell = HIGH.medium[`cellobject|${rule}`], med = GOLDEN.medium[`cellobject|${rule}`];
      expect([rule, cell.fragmentShader.includes(marker), cell.vertexShader === med.vertexShader, cell.fragmentShader === med.fragmentShader]).toEqual([rule, false, true, true]);
    }
  });
});

describe('Phase 5: the per-pixel terms', () => {
  it('dwPN is the retail normal: the step never assigns dwPN and adds no varying; the seam declares it from three\'s interpolated normal', () => {
    const { step } = createSmoothStep();
    expect([step.vertexOnce, step.vertexPars, step.vertexSum]).toEqual([undefined, undefined, undefined]);
    expect(/\bdwPN\s*=[^=]/.test(SMOOTH_FRAGMENT + SMOOTH_FRAGMENT_PARS)).toBe(false);
    const fs = HIGH.medium['object|d3d'].fragmentShader;
    expect(fs).toContain('vec3 dwPN = normalize( normal ) * DW_FACE_SIGN;');
    const vsHigh = HIGH.medium['object|d3d'].vertexShader.match(/^\s*varying\s+\w+\s+\w+/gm) ?? [];
    const vsMed = GOLDEN.medium['object|d3d'].vertexShader.match(/^\s*varying\s+\w+\s+\w+/gm) ?? [];
    // High adds only the seam's direct-share varyings over Medium, nothing of Phase 5's own.
    expect(vsHigh.map((v) => v.trim()).filter((v) => !vsMed.map((m) => m.trim()).includes(v))).toEqual(['varying vec3 vDwDirect', 'varying vec3 vDwDirectBack']);
  });

  it('object: the sun per pixel on dwPN; envcell: the pool per pixel at - vViewPosition; neither path in the other kind', () => {
    const base = { NUM_DIR_LIGHTS: '1', NUM_POINT_LIGHTS: '2' };
    const obj = preprocess(HIGH.medium['object|d3d'].fragmentShader, base).lines.join('\n');
    expect(obj).toContain('dwDirL += directionalLights[ i ].color * saturate( dot( dwPN, directionalLights[ i ].direction ) );');
    expect(obj).not.toContain('dwPxPointD3d( pointLights[ i ]');
    expect(obj).not.toContain('dwPxPool(');
    const cell = preprocess(HIGH.medium['envcell|d3d'].fragmentShader, base).lines.join('\n');
    expect(cell).toContain('dwDirL = dwPxAdd( dwDirL, dwPxPool( pointLights[ i ], - vViewPosition, dwPN, dwPx1999 ) );');
    expect(cell).not.toContain('acPointLight( pointLights[ i ], - vViewPosition'); // the fragment never runs the retail term per pixel
    expect(cell).not.toContain('directionalLights[ i ].direction');
  });

  it('the lights step reads the same dwPN, after this step', () => {
    const fs = HIGH.medium['object|d3d'].fragmentShader;
    expect(fs).toContain('vec3 dwLN = dwPN;');
    expect(fs.indexOf(marker)).toBeGreaterThan(0);
    expect(fs.indexOf(marker)).toBeLessThan(fs.indexOf('/* dw:lights */'));
  });
});

describe('Phase 5: the 1999 point rule', () => {
  it('the fragment carries one pool function (and its combine) under both rules (the rule is the dwPx1999 argument), and defines no AC_POINT_1999', () => {
    for (const rule of ['d3d', 'software1999']) {
      const { lines, defs } = preprocess(HIGH.medium[`envcell|${rule}`].fragmentShader, { NUM_DIR_LIGHTS: '0', NUM_POINT_LIGHTS: '1' });
      expect([rule, `${fnBody(lines, 'dwPxPool')}\n${fnBody(lines, 'dwPxAdd')}`.trim()]).toEqual([rule, SMOOTH_POOL_FN.trim()]);
      expect([rule, defs.has('AC_POINT_1999')]).toEqual([rule, false]);
    }
  });

  it('dwPx1999 follows pointLightRule every frame and goes back to 0 after it', () => {
    const saved = pointLightRule.value;
    try {
      const s = createSmoothStep();
      const u = s.step.uniforms!.dwPx1999;
      const fx = { effects: presetEffects('high') };
      pointLightRule.value = 'software1999'; s.update(fx);
      expect(u.value).toBe(1);
      pointLightRule.value = 'd3d'; s.update(fx);
      expect(u.value).toBe(0);
      pointLightRule.value = 'software1999'; s.update(fx); s.reset();
      expect(u.value).toBe(0);
    } finally { pointLightRule.value = saved; }
  });
});

describe('Phase 5: gfx-ab rows', () => {
  it('noon, the dungeon and the Town Network hub must differ from Classic, midnight is reported only, Medium vs High differs indoors, and noon High is captured for review', () => {
    const rows = SMOOTH_TABLE.rows.map((r) => [r.scene, r.a ?? 'classic', r.b, r.expect]);
    expect(rows).toEqual([
      ['holtburg-noon', 'classic', 'fx:smoothing', 'differs'],
      ['holtburg-midnight', 'classic', 'fx:smoothing', 'any'],
      ['dungeon', 'classic', 'fx:smoothing', 'differs'],
      ['dungeon', 'medium', 'high', 'differs'],
      ['town-network', 'classic', 'fx:smoothing', 'differs'],
      ['town-network', 'medium', 'high', 'differs'],
      ['town-network', 'classic', 'fx:ao', 'differs'],
      ['town-network-wall', 'medium', 'high', 'any'],
      ['holtburg-noon', 'medium', 'high', 'any'],
    ]);
    expect(SMOOTH_TABLE.scenes!.map((sc) => sc.name)).toEqual(['town-network', 'town-network-wall']);
    for (const r of SMOOTH_TABLE.rows) if (r.expect === 'differs') expect(r.minPctOver).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------- the soft pool (owner stage test, 2026-12-01)

const TORCH_FALLOFF = 4; // a DAT torch: intensity 100, falloff 4 (Town Network hub, measured live)
const CEIL_FALLOFF = 7;
const WARM: Rgb = [1, 0.79, 0.6];
const staticLight = (pos: Rgb, falloff: number, intensity = 100, colour: Rgb = WARM): PxPoolLight => ({
  position: pos, color: [colour[0] * intensity, colour[1] * intensity, colour[2] * intensity], distance: retailLightRange(falloff), decay: retailStaticLightDecay(intensity),
});
const UP: Rgb = [0, 1, 0];
/** A DAT dynamic light (an object's Setup light: decay = its intensity, colour = raw x intensity), as ObjectLights builds it. */
const datDynamicLight = (position: Rgb, falloff: number, I = 100, raw: Rgb = [1, 1, 1]): PxPoolLight =>
  ({ position, color: [raw[0] * I, raw[1] * I, raw[2] * I], distance: retailLightRange(falloff), decay: retailDynamicLightDecay(I) });
const FLOOR = (x: number): Rgb => [x, 0, 0];
/** Sample a profile along +x on the floor (normal up) at `step` metres, from 0 to `to`. */
function profile(fn: (p: Rgb) => number, to: number, step = 0.01): number[] {
  const out: number[] = [];
  for (let x = 0; x <= to + 1e-9; x += step) out.push(fn(FLOOR(x)));
  return out;
}
/** The distance over which a profile falls from `hi` to `lo` of its peak (first crossings, metres). */
function fallWidth(v: number[], step: number, hi = 0.9, lo = 0.1): number {
  const peak = Math.max(...v);
  const a = v.findIndex((x) => x < hi * peak), b = v.findIndex((x) => x < lo * peak);
  return (b - a) * step;
}
const maxStep = (v: number[]): number => v.slice(1).reduce((m, x, i) => Math.max(m, Math.abs(x - v[i])), 0);

describe('Phase 5: the soft pool term', () => {
  it('the compiled GLSL evaluates to pxPoolLight over a grid (distance incl. 1e-5 and the range, angle, falloff, intensity, rule, static and dynamic, the fade and hold bands)', () => {
    // The function as High's envcell programs carry it (both rules), run numerically by the GLSL-subset evaluator.
    const fns = ['d3d', 'software1999'].map((rule) => {
      const { lines } = preprocess(HIGH.medium[`envcell|${rule}`].fragmentShader, { NUM_DIR_LIGHTS: '0', NUM_POINT_LIGHTS: '1' });
      const body = fnBody(lines, 'dwPxPool');
      expect([rule, body.length > 0]).toEqual([rule, true]);
      return glslFunction(body);
    });
    expect(fns.length).toBe(2);
    const lights: PxPoolLight[] = [];
    for (const falloff of [2, 4, 7]) for (const I of [100, 37]) {
      lights.push(staticLight([0, 0, 0], falloff, I));
      lights.push({ position: [0, 0, 0], color: [0.9 * I / 40, 0.7 * I / 40, 0.5 * I / 40], distance: retailLightRange(falloff), decay: I === 100 ? 1 : 0 });
      lights.push(datDynamicLight([0, 0, 0], falloff, I)); // a spell projectile's Setup light (the soft dynamic branch)
    }
    const dirs: Rgb[] = [[0, 1, 0], [0.6, 0.8, 0], [1, 0, 0], [0.6, -0.8, 0], [-0.3, 0, 0.9539392014169457], [-0.6, 0.8, 0], [-1, 0, 0]];
    let checked = 0, nonZero = 0;
    for (const L of lights) {
      const R0 = L.distance;
      const dists = [1e-5, 0.3, 0.999, 1, 2.5, 0.65 * R0, 0.8 * R0, 0.86 * R0, R0 * 0.8666666666666667, R0 * 0.6666666666666666, 0.9 * R0, 0.99 * R0, R0, R0 * 1.01,
        R0 * 1.1, R0 * 1.3, R0 * 1.45, R0 * 1.5, R0 * 1.516, R0 * 1.52, R0 * 1.6]; // past R0: the spread reach (review 2026-12-02)
      for (const dist of dists) for (const n of dirs) for (const [k, r99] of [[0, false], [1, true]] as const) {
        // The point sits at distance `dist` along -x from the light, so L = +x; the normal's x is N.L.
        const p: Rgb = [-dist, 0, 0];
        const ts = pxPoolLight(L, p, n, r99);
        const gl = fns[k]({ position: L.position, color: L.color, distance: L.distance, decay: L.decay } as GVal, p, n, r99 ? 1 : 0) as number[];
        for (let c = 0; c < 3; c++) expect([L.decay, L.distance, dist, n.join(','), r99, c, gl[c]]).toEqual([L.decay, L.distance, dist, n.join(','), r99, c, expect.closeTo(ts[c], 9)]);
        checked++; if (ts[0] > 0) nonZero++;
      }
    }
    // Depth bands behind the plane (static hold): the light at depth h behind a floor facing up.
    for (const h of [0.2, 0.5, 1.0, 1.4, 1.5, 1.6, 1.75, 1.9, 2.0, 2.5, 3]) for (const r99 of [false, true]) {
      const L = staticLight([0, -h, 0], 7), p: Rgb = [1.2, 0, 0];
      const gl = fns[r99 ? 1 : 0](L as unknown as GVal, p, UP, r99 ? 1 : 0) as number[];
      expect([h, r99, gl[0]]).toEqual([h, r99, expect.closeTo(pxPoolLight(L, p, UP, r99)[0], 9)]);
      checked++;
    }
    expect(checked).toBeGreaterThan(800);
    expect(nonZero).toBeGreaterThan(200);
  });

  it('a torch over the floor spreads: it thins over several metres (no plateau and rim) and reaches well past retail\'s range (owner, 2026-12-02)', () => {
    const lp: Rgb = [0, 2.1, 0], L = staticLight(lp, TORCH_FALLOFF);
    const step = 0.01, to = 10;
    const retail = profile((p) => retailStaticPointLight(p, UP, lp, WARM, 100, TORCH_FALLOFF)[0], to, step);
    const soft = profile((p) => pxPoolLight(L, p, UP)[0], to, step);
    const lastLit = (v: number[]): number => { let i = v.length - 1; while (i >= 0 && !(v[i] > 0)) i--; return i * step; };
    // Measured 2026-12-02: retail falls 90% -> 10% in 1.05 m (from 3.48 m) and is dark past 4.75 m; the spread pool falls
    // over 4.84 m (from 1.53 m to 6.37 m) and is dark past 8.85 m. The first soft pool (#73) took 1.96 m.
    expect(fallWidth(retail, step)).toBeLessThan(1.2); // the control: retail's plateau ends in about a metre
    expect(fallWidth(soft, step)).toBeGreaterThan(4 * fallWidth(retail, step));
    expect(lastLit(soft)).toBeGreaterThan(1.6 * lastLit(retail));
    const shoulder = soft.findIndex((x) => x < 0.9 * soft[0]);
    expect(shoulder).toBeGreaterThan(0);
    expect(shoulder * step).toBeLessThan(2); // no flat disc under the torch
    expect(maxStep(soft)).toBeLessThan(0.2 * maxStep(retail));
    expect(maxStep(soft)).toBeLessThan(0.01); // 1 cm samples: continuous
    expect(soft[0]).toBeGreaterThan(0.85 * WARM[0]); // under the torch it still nearly reaches the light's colour
    expect(soft.at(-1)).toBe(0);
  });

  it('a light behind a wall leaves no dark disc: the face is lit evenly, brightest nearest the light (retail has the hole)', () => {
    // A wall in the x-y plane facing +z; the light 0.5 m behind it (z = -0.5).
    const N: Rgb = [0, 0, 1], lp: Rgb = [0, 2, -0.5], L = staticLight(lp, CEIL_FALLOFF);
    const at = (r: number): Rgb => [r, 2, 0];
    const retail = (r: number) => retailStaticPointLight(at(r), N, lp, WARM, 100, CEIL_FALLOFF)[0];
    expect(retail(0)).toBe(0); // the control: retail's hole under the light ...
    expect(retail(1.5)).toBeGreaterThan(0.9 * WARM[0]); // ... inside a saturated ring
    const soft: number[] = [];
    for (let r = 0; r <= 9.1; r += 0.01) soft.push(pxPoolLight(L, at(r), N)[0]);
    expect(soft[0]).toBeGreaterThan(0.5 * WARM[0]);
    for (let i = 1; i < soft.length; i++) expect(soft[i]).toBeLessThanOrEqual(soft[i - 1] + 1e-12);
    expect(maxStep(soft)).toBeLessThan(0.01);
  });

  it('a light in front of the face keeps retail\'s wrap; one just behind the plane is held at the grazing value; one 2.5 m behind is retail\'s (zero at its foot)', () => {
    const L = staticLight([0, 0, 2.5], CEIL_FALLOFF);
    const facing = pxPoolLight(L, [0, 0, 0], [0, 0, 1])[0], grazing = pxPoolLight(L, [0, 0, 0], [1, 0, 0])[0];
    expect(facing).toBeGreaterThan(grazing);
    expect(grazing).toBeGreaterThan(0);
    // Behind the plane by 0.3 m (within PX_POOL_HOLD[0]): exactly the grazing value at the same distance.
    const near = staticLight([0, 0, -0.3], CEIL_FALLOFF), side = staticLight([0.3, 0, 0], CEIL_FALLOFF);
    expect(pxPoolLight(near, [0, 0, 0], [0, 0, 1])[0]).toBeCloseTo(pxPoolLight(side, [0, 0, 0], [0, 0, 1])[0], 12);
    expect(pxPoolLight(L, [0, 0, 0], [0, 0, -1])[0]).toBe(0); // 2.5 m behind: past PX_POOL_HOLD[1], retail's wrap
    expect(PX_POOL_HOLD).toEqual([1.5, 2.0]);
  });

  it('the back face of a pillar beside a torch is lit at the hold value, 1/3 of the wrap, as the owner accepted (2026-12-01)', () => {
    // A 1 m pillar along y; its front face at z = 0 facing +z, its back face at z = -1 facing -z. The torch stands
    // `gap` in front of the front face, so the back face is gap + 1 m behind the light's plane.
    for (const gap of [0.3, 0.4, 0.5]) {
      const lp: Rgb = [0, 2, gap], torch = staticLight(lp, TORCH_FALLOFF);
      for (const [x, y] of [[0, 2], [0.4, 1.5], [-0.3, 0.8]]) {
        const back: Rgb = [x, y, -1];
        const d = Math.hypot(back[0] - lp[0], back[1] - lp[1], back[2] - lp[2]);
        // The same light at the same distance but in the face's plane (cos 0): the grazing wrap.
        const inPlane = staticLight([x + d, y, -1], TORCH_FALLOFF);
        const want = pxPoolLight(inPlane, back, [0, 0, -1])[0];
        expect(want).toBeGreaterThan(0.05);
        expect([gap, x, y, pxPoolLight(torch, back, [0, 0, -1])[0]]).toEqual([gap, x, y, expect.closeTo(want, 12)]);
        expect(retailStaticPointLight(back, [0, 0, -1], lp, WARM, 100, TORCH_FALLOFF)[0]).toBe(0); // retail: the dark side
      }
    }
  });

  it('a light in the next room does not light through the wall: 2 m and 4 m behind the plane give no more than retail (review F1)', () => {
    const N: Rgb = [0, 0, 1];
    // Structural (min with retail past the hold), so large falloffs and low intensities hold too (review 2026-12-02: falloff 15/20 broke it before).
    for (const [depth, falloff] of [[2, TORCH_FALLOFF], [3, TORCH_FALLOFF], [4, CEIL_FALLOFF], [2, CEIL_FALLOFF], [2, 10], [2, 15], [2.5, 20]] as const) for (const I of [100, 37, 10]) {
      const lp: Rgb = [0, 2, -depth], L = staticLight(lp, falloff, I);
      for (let r = 0; r <= 25; r += 0.05) {
        const at: Rgb = [r, 2, 0];
        const retail = retailStaticPointLight(at, N, lp, WARM, I, falloff)[0];
        expect([depth, falloff, I, r, pxPoolLight(L, at, N)[0] <= retail + 1e-9]).toEqual([depth, falloff, I, r, true]);
      }
    }
  });

  it('a dimmer light (I 37, 10) keeps the same shape: the same reach, a lower peak, no step', () => {
    const lp: Rgb = [0, 2.1, 0], step = 0.01;
    const full = profile((p) => pxPoolLight(staticLight(lp, TORCH_FALLOFF), p, UP)[0], 10, step);
    const lastLit = (v: number[]): number => { let i = v.length - 1; while (i >= 0 && !(v[i] > 0)) i--; return i; };
    for (const I of [37, 10]) {
      const dim = profile((p) => pxPoolLight(staticLight(lp, TORCH_FALLOFF, I), p, UP)[0], 10, step);
      expect([I, lastLit(dim)]).toEqual([I, lastLit(full)]);
      expect(dim[0]).toBeLessThan(full[0]);
      expect(dim[0]).toBeGreaterThan(0.1 * WARM[0]);
      expect(maxStep(dim)).toBeLessThan(0.01);
    }
  });

  it('the reach grows by at most PX_POOL_EXTRA_MAX_M: a falloff-7 light reaches retail + 4 m, not 1.75x', () => {
    const lp: Rgb = [0, 0, 0], N: Rgb = [-1, 0, 0], st = staticLight(lp, CEIL_FALLOFF), R0 = retailLightRange(CEIL_FALLOFF) * 1.3 / 1.5;
    expect(R0 * PX_POOL_SPREAD).toBeGreaterThan(R0 + PX_POOL_EXTRA_MAX_M);
    expect(pxPoolLight(st, [R0 + PX_POOL_EXTRA_MAX_M, 0, 0], N)[0]).toBe(0);
    expect(pxPoolLight(st, [R0 + PX_POOL_EXTRA_MAX_M - 0.5, 0, 0], N)[0]).toBeGreaterThan(0);
  });

  it('overlapping pools combine softly: the compiled dwPxAdd is pxPoolAdd, and a row of ceiling lights stays under the ceiling and keeps thinning', () => {
    const { lines } = preprocess(HIGH.medium['envcell|d3d'].fragmentShader, { NUM_DIR_LIGHTS: '0', NUM_POINT_LIGHTS: '1' });
    const add = glslFunction(fnBody(lines, 'dwPxAdd'));
    for (const a of [[0, 0, 0], [0.3, 0.5, 0.9], [1, 1, 1]] as Rgb[]) for (const c of [[0, 0.2, 0.4], [0.7, 0.7, 0.7], [2.25, -0.1, 1]] as Rgb[]) {
      const gl = add(a as GVal, c as GVal) as number[], ts = pxPoolAdd(a, c);
      for (let i = 0; i < 3; i++) expect(gl[i]).toBeCloseTo(ts[i], 9);
    }
    // Four falloff-7 lights 3 m above the floor, 2.5 m apart (review: summed and clamped, two of them already went flat white).
    const ls = [0, 2.5, 5, 7.5].map((x) => staticLight([x, 3, 0], CEIL_FALLOFF));
    const at = (x: number): number => ls.reduce<Rgb>((acc, L) => pxPoolAdd(acc, pxPoolLight(L, FLOOR(x), UP)), [0, 0, 0])[2];
    const row: number[] = [];
    for (let x = 0; x <= 7.5; x += 0.05) row.push(at(x));
    expect(Math.max(...row)).toBeLessThan(1);
    const away: number[] = [];
    for (let x = 7.5; x <= 22; x += 0.05) away.push(at(x));
    for (let i = 1; i < away.length; i++) expect(away[i]).toBeLessThanOrEqual(away[i - 1] + 1e-12);
    expect(away.at(-1)).toBe(0);
  });

  it('dynamic lights keep retail\'s zero on faces turned away (d3d N.L / d, and the 1999 wrap below its threshold)', () => {
    const dyn: PxPoolLight = { position: [0, 2, 0], color: [2.25, 2.25, 2.25], distance: retailLightRange(10), decay: 1 };
    const DOWN: Rgb = [0, -1, 0];
    for (const x of [0, 0.5, 1, 3]) {
      expect([x, pxPoolLight(dyn, FLOOR(x), DOWN, false)[0]]).toEqual([x, 0]);
      expect([x, pxPoolLight(dyn, FLOOR(x), DOWN, true)[0]]).toEqual([x, ac1999PointLight(FLOOR(x), DOWN, [0, 2, 0], 2.25, 10)]);
    }
    expect(pxPoolLight(dyn, FLOOR(0), DOWN, true)[0]).toBe(0);
  });

  it('the reach (retail range x PX_POOL_SPREAD for a static light in front): zero at and beyond it, and fading to zero before it (no ring at the cut)', () => {
    const lp: Rgb = [0, 0, 0], N: Rgb = [-1, 0, 0];
    const st = staticLight(lp, TORCH_FALLOFF), R = retailLightRange(TORCH_FALLOFF) * 1.3 / 1.5 * PX_POOL_SPREAD;
    expect(pxPoolLight(st, [R, 0, 0], N)[0]).toBe(0);
    expect(pxPoolLight(st, [R - 0.01, 0, 0], N)[0]).toBeLessThan(1e-3);
    const hw: PxPoolLight = { position: lp, color: [2.25, 2.25, 2.25], distance: 15, decay: 1 };
    expect(pxPoolLight(hw, [15, 0, 0], N)[0]).toBe(0);
    expect(pxPoolLight(hw, [14.99, 0, 0], N)[0]).toBeLessThan(1e-4);
  });

  it('a spell projectile\'s light (DAT dynamic, I 100) under a ceiling: no white disc, its colour kept, thinning over metres (owner, 2026-12-03)', () => {
    // A Flame Bolt (falloff 8) 2 m under the ceiling, tinted orange. The ceiling faces down at it.
    const ORANGE: Rgb = [1.0, 0.55, 0.22], DOWN: Rgb = [0, -1, 0];
    const L = datDynamicLight([0, -2, 0], 8, 100, ORANGE);
    const at = (x: number): Rgb => pxPoolLight(L, FLOOR(x), DOWN);
    // Retail's hardware term saturates every channel out to most of the range: white, a flat disc.
    const retail = (x: number): number => Math.min(1, retailHardwarePointLight(FLOOR(x), DOWN, [0, -2, 0], ORANGE, 100, 8)[2]);
    expect(retail(0)).toBe(1); expect(retail(6)).toBe(1);
    const prof: number[] = [];
    for (let x = 0; x <= 12; x += 0.05) {
      const c = at(x);
      prof.push(c[0]);
      if (c[0] > 0) { // the hue survives: every channel in the tint's proportion, none saturated
        expect([x, c[1] / c[0], c[2] / c[0]]).toEqual([x, expect.closeTo(0.55, 9), expect.closeTo(0.22, 9)]);
        expect(c[0]).toBeLessThan(1);
      }
    }
    for (let i = 1; i < prof.length; i++) expect(prof[i]).toBeLessThanOrEqual(prof[i - 1] + 1e-12);
    expect(at(0)[0]).toBeGreaterThan(0.7);
    expect(at(5)[0]).toBeGreaterThan(0.15); expect(at(5)[0]).toBeLessThan(0.5);
    expect(at(8)[0]).toBeLessThan(0.12);
    // No plateau: from 90 % to 10 % of the peak spans metres, not a rim.
    const peak = prof[0], i90 = prof.findIndex((v) => v < 0.9 * peak), i10 = prof.findIndex((v) => v < 0.1 * peak);
    expect((i10 - i90) * 0.05).toBeGreaterThan(4);
    // Faces turned away stay dark (retail's N.L).
    expect(pxPoolLight(L, FLOOR(1), [0, 1, 0])[0]).toBe(0);
  });

  it('a DAT dynamic light keeps the 1999 rule\'s term, and the viewer light (decay 1) is not one', () => {
    const lp: Rgb = [0, 2, 0], L = datDynamicLight(lp, 8, 100);
    for (const x of [0, 1, 3]) expect([x, pxPoolLight(L, FLOOR(x), UP, true)[0]]).toEqual([x, expect.closeTo(ac1999PointLight(FLOOR(x), UP, lp, 100, 8), 4)]);
    expect(retailDynamicLightDecay(100)).toBe(100);
    expect(retailDynamicLightDecay(0.5)).toBe(2); // a DAT light below the tag's floor still reads as one
  });

  it('a hardware light (the viewer light) is retail\'s N.L / d inside three quarters of its range', () => {
    const lp: Rgb = [0, 2, 0], hw: PxPoolLight = { position: lp, color: [2.25, 2.25, 2.25], distance: retailLightRange(10), decay: 1 };
    for (const x of [0, 1, 3, 6, 10]) {
      const want = retailHardwarePointLight(FLOOR(x), UP, lp, [1, 1, 1], 2.25, 10)[0];
      expect([x, pxPoolLight(hw, FLOOR(x), UP)[0]]).toEqual([x, expect.closeTo(want, 12)]);
    }
  });

  it('the 1999 rule: static reach = falloff x PX_POOL_SPREAD, and a dynamic light is the 1999 wrap over max( d^2, 1 ) (no N.L / d)', () => {
    const lp: Rgb = [0, 2, 0], st = staticLight(lp, TORCH_FALLOFF), reach = 4 * PX_POOL_SPREAD;
    expect(pxPoolLight(st, FLOOR(Math.sqrt(reach * reach - 4) + 0.01), UP, true)[0]).toBe(0); // d just past the reach
    expect(pxPoolLight(st, FLOOR(Math.sqrt(reach * reach - 4) - 0.5), UP, true)[0]).toBeGreaterThan(0);
    expect(pxPoolLight(st, FLOOR(Math.sqrt(reach * reach - 4) + 0.01), UP, false)[0]).toBeGreaterThan(0); // d3d reaches farther (falloff x 1.3)
    expect(pxPoolLight(st, FLOOR(3), UP, true)[0]).toBeGreaterThan(0);
    const dyn: PxPoolLight = { position: lp, color: [2.25, 2.25, 2.25], distance: retailLightRange(10), decay: 1 };
    for (const x of [0, 1, 3]) {
      const want = ac1999PointLight(FLOOR(x), UP, lp, 2.25, 10);
      expect([x, pxPoolLight(dyn, FLOOR(x), UP, true)[0]]).toEqual([x, expect.closeTo(want, 6)]); // 0.6666667 there, 1 / 1.5 here
    }
  });
});
