/**
 * W1, the `vividGrade` effect (High): the colour grade with its literals as parameters and three presets (Warm, Vivid, Golden hour). Pinned here:
 *   1. OFF = TODAY: the plain `acGradeCore` text is byte for byte what it was (hash taken from origin/acgl2), the Frame block's grade slots stay 0 and the stage uploads nothing
 *      unless the vivid grade is on, so the programs take the old call;
 *   2. the vivid function at its default parameters IS the old grade (the shipped GLSL text is evaluated, the reference is the old maths written out by hand);
 *   3. each preset's shipped GLSL against an independent JS mirror, and the presets really are brighter, more saturated and warmer than today's grade;
 *   4. the stage path and the inline path hand `acGradeVivid` the same six numbers, for every preset, so they draw the same pixel;
 *   5. the host: effect -> record -> frame input / post chain, the preset pick and the live overrides, and the effect key (High only).
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FRAME_OFFSET, FRAME_FLOATS, packFrame } from '../packages/acgl2/src/gl/Ubo.js';
import { GLSL_GRADE_CORE, GLSL_GRADE_SELECT, GLSL_GRADE_VIVID, GRADE_PARAM_COUNT as ACGL_COUNT, GRADE_PARAM_DEFAULTS } from '../packages/acgl2/src/shaders/gradeMath.js';
import { GRADE_FRAGMENT, GRADE_FRAGMENT_VIVID } from '../packages/acgl2/src/shaders/grade.js';
import { gradeTwinFragment, gradeTwinVivid, hasGradeTwin } from '../packages/acgl2/src/shaders/gradeInline.js';
import { GLSL_BLOCKS, GLSL_BLOCKS_VIVID } from '../packages/acgl2/src/shaders/common.js';
import { Acgl2 } from '../packages/acgl2/src/index.js';
import type { ProgramSet } from '../packages/acgl2/src/gl/ProgramSet.js';
import { PIPE_MESH_OPAQUE } from '../packages/acgl2/src/draw/Pipelines.js';
import { preDistanceFog } from './_harness/preDistanceFog.ts';
import { preHighlight } from './_harness/preHighlight.ts';
import { preMpaDepthCut } from './_harness/preMpaDepthCut.ts';
import { goldenHashes } from '../tools/w1-grade-golden.ts';
import { preMoonBoxSky } from './_harness/preMoonBoxSky.ts';
import { preSharedLandFragment } from './_harness/preSharedLandFragment.ts';
import { preAnchorWater } from './_harness/preAnchorWater.ts';
import { preFoamStrength } from './_harness/preFoamStrength.ts';
import { preRippleFilter } from './_harness/preRippleFilter.ts';
import { readFileSync } from 'node:fs';
import { GRASS_ALL_PROGRAMS, grassProgramSources, programSources } from '../packages/acgl2/src/shaders/index.js';
import { createGradeStage } from '../packages/acgl2/src/post/GradeStage.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { rig } from './_harness/acgl2WorldRig.ts';
import { glslFunction } from './_harness/glslEval.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { GRADE_PARAM_COUNT, GRADE_PARAM_NAMES, GRADE_PRESETS, GRADE_PRESET_ORDER, createGradeRecord, gradeRecord } from '../packages/world-geom/src/records/grade.js';
import { GradeHost, installGrade } from '../packages/renderer/src/dreamweave/acgl2/gradeHost.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { GFX_DEBUG_TOOLS, installEnhancedGraphics, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.ts';
import { preSoftShadow } from './_harness/preSoftShadow.ts';

type V3 = [number, number, number];
const lumOf = (c: readonly number[]): number => c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;
const clamp01 = (x: number): number => Math.min(1, Math.max(0, x));
const smooth = (a: number, b: number, x: number): number => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };

/** The shoulder as the shipped text writes it (unchanged by W1; the evaluator cannot run its `const` statement). */
const shoulder1 = (x: number): number => (x <= 0.75 ? x : 0.75 + 0.25 * (1 - Math.exp(-(x - 0.75) / 0.25)));
const shoulder = (x: readonly number[], w: number): number[] => {
  const xs = x.map((v) => Math.min(v, 6e4));
  const m = Math.max(xs[0], xs[1], xs[2]);
  const hue = m <= 0.75 ? xs : xs.map((v) => v * (shoulder1(m) / m));
  return hue.map((h, i) => h + (Math.min(xs[i], 1) - h) * w);
};

/** The OLD grade, written out by hand from the pre-W1 `acGradeCore` text (origin/acgl2 gradeMath.ts): the golden the vivid function must equal at its defaults. */
function oldGrade(s0: V3, fc: [number, number], size: [number, number], exposure: number, saturation: number): number[] {
  const wSrc = smooth(1.32, 1.6, Math.max(s0[0], s0[1], s0[2]));
  let c = shoulder(s0.map((v) => v * exposure), wSrc);
  const lum = lumOf(c);
  c = c.map((v) => clamp01(Math.max(lum + (v - lum) * saturation, 0)));
  c = c.map((v) => v + (v * v * (3 - 2 * v) - v) * 0.22);
  const lw = lumOf(c), t = smooth(0.15, 0.75, lw);
  const cool = [0.97, 0.99, 1.04], warm = [1.025, 1.01, 0.98];
  c = c.map((v, i) => v * (cool[i] + (warm[i] - cool[i]) * t));
  const q = [fc[0] / size[0] - 0.5, fc[1] / size[1] - 0.5];
  c = c.map((v) => clamp01(v * (1 - 0.22 * (q[0] * q[0] + q[1] * q[1]))));
  return wSrc > 0 ? c.map((v, i) => v + (Math.min(s0[i], 1) - v) * wSrc) : c;
}

/** An independent mirror of the vivid grade (the maths as the doc comment states it), for the presets' golden values. */
function vividMirror(s0: V3, fc: [number, number], size: [number, number], p: readonly number[]): number[] {
  const [exposure, saturation, sCurve, warmth, lift, vignette] = p;
  const wSrc = smooth(1.32, 1.6, Math.max(...s0));
  let c = shoulder(s0.map((v) => v * exposure), wSrc);
  const lum = lumOf(c);
  c = c.map((v) => clamp01(Math.max(lum + (v - lum) * saturation, 0)));
  c = c.map((v) => v + (v * v * (3 - 2 * v) - v) * sCurve);
  c = c.map((v) => v + lift * (1 - v) * (1 - v));
  const t = smooth(0.15, 0.75, lumOf(c));
  const cool = [0.97, 0.99, 1.04], warm = [1.025, 1.01, 0.98];
  c = c.map((v, i) => v * (1 + warmth * (cool[i] + (warm[i] - cool[i]) * t - 1)));
  const q = [fc[0] / size[0] - 0.5, fc[1] / size[1] - 0.5];
  c = c.map((v) => clamp01(v * (1 - vignette * (q[0] * q[0] + q[1] * q[1]))));
  return c.map((v, i) => v + (Math.min(s0[i], 1) - v) * wSrc);
}

/** The SHIPPED GLSL text of `acGradeVivid`, run by the evaluator, given the six parameters the way the Frame block / stage uniforms hand them. */
const shippedVivid = glslFunction(GLSL_GRADE_VIVID, { fns: { shoulder: (x, w) => shoulder(x as number[], w as number) } });
const runVivid = (s0: V3, fc: [number, number], size: [number, number], p: ArrayLike<number>): number[] =>
  shippedVivid(s0, fc, size, [p[0], p[1], p[2]], [p[3], p[4], p[5]]) as number[];

/** Pixels spanning shadows, mids, highlights, a coloured purple, a light source above 1.32 and the picture corners. */
const PIXELS: Array<{ s: V3; fc: [number, number] }> = [
  { s: [0.05, 0.04, 0.08], fc: [320, 200] }, { s: [0.25, 0.3, 0.35], fc: [100, 80] }, { s: [0.5, 0.5, 0.5], fc: [320, 200] }, { s: [0.7, 0.62, 0.55], fc: [10, 390] },
  { s: [0.35, 0.15, 0.6], fc: [320, 200] }, { s: [0.95, 0.9, 0.8], fc: [630, 5] }, { s: [1.2, 1.1, 1.0], fc: [320, 200] }, { s: [1.5, 1.45, 1.4], fc: [200, 200] }, { s: [2.4, 1.2, 0.3], fc: [320, 2] },
];
const SIZE: [number, number] = [640, 400];

describe('OFF = TODAY: the plain grade is the grade it was', () => {
  it('GLSL_GRADE_CORE is byte for byte the origin/acgl2 text (sha-256 taken from that revision)', () => {
    expect(createHash('sha256').update(GLSL_GRADE_CORE).digest('hex')).toBe('9cdebcd7822d90acf0b18dcd6c36e301ad9fb89ce3234ce1669cb664e60f3703');
  });
  it('the Frame block\'s grade slots are 0 with no parameters (the programs then take acGradeCore), and also while the inline grade is off or sizeless', () => {
    const base = {
      view: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), proj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      sunDir: [0, 1, 0], sunColor: [1, 1, 1], ambient: [0.1, 0.2, 0.3], objectAmbientScale: 1, fog: null, outputSrgb: true, time: 0,
    };
    const slots = (f: Record<string, unknown>): number[] => { const o = new Float32Array(FRAME_FLOATS).fill(7); packFrame(o, { ...base, ...f } as never); return Array.from(o.slice(FRAME_OFFSET.gradeA, FRAME_OFFSET.gradeB + 4)); };
    const zeros = new Array(8).fill(0);
    expect(slots({ gradeInline: true, gradeWidth: 640, gradeHeight: 400 })).toEqual(zeros);
    expect(slots({ gradeInline: true, gradeWidth: 640, gradeHeight: 400, gradeParams: null })).toEqual(zeros);
    expect(slots({ gradeInline: false, gradeWidth: 640, gradeHeight: 400, gradeParams: [1, 1, 1, 1, 1, 1] })).toEqual(zeros);
    expect(slots({ gradeInline: true, gradeWidth: 0, gradeHeight: 0, gradeParams: [1, 1, 1, 1, 1, 1] })).toEqual(zeros);
  });
  it('the grade stage with no parameters uploads no vivid uniform, however many frames it draws', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: [] });
    const stage = createGradeStage(() => true, () => null);
    const ctx = { gl: fake.gl, width: 64, height: 32, color: fake.gl.createTexture()!, depth: null, hdr: false, drawFullscreen: () => {} };
    expect(stage.prepare!(fake.gl, () => {})).toBe(true);
    for (let i = 0; i < 4; i++) stage.render(ctx as never);
    expect(fake.count('uniform4f')).toBe(0);
  });
});

describe('the vivid function at the default parameters is the old grade', () => {
  it('the defaults are today\'s literals, and the two packages agree on the parameter count and order', () => {
    expect(Array.from(GRADE_PARAM_DEFAULTS)).toEqual([1.0, 1.15, 0.22, 1.0, 0.0, 0.22]);
    expect(ACGL_COUNT).toBe(GRADE_PARAM_COUNT);
    expect(GRADE_PARAM_NAMES).toEqual(['exposure', 'saturation', 'sCurve', 'warmth', 'lift', 'vignette']);
  });
  it('shipped acGradeVivid(defaults) equals the hand-written old grade on every sample pixel (shadows to light source)', () => {
    for (const { s, fc } of PIXELS) {
      const a = runVivid(s, fc, SIZE, GRADE_PARAM_DEFAULTS), b = oldGrade(s, fc, SIZE, 1.0, 1.15);
      for (let i = 0; i < 3; i++) expect(a[i], `${s} @${fc} [${i}]`).toBeCloseTo(b[i], 9);
    }
  });
  it('control: moving any one parameter off its default changes the pixel (so the equality above is not vacuous)', () => {
    const mid = PIXELS[3];
    const ref = runVivid(mid.s, mid.fc, SIZE, GRADE_PARAM_DEFAULTS);
    for (let k = 0; k < GRADE_PARAM_COUNT; k++) {
      const p = Array.from(GRADE_PARAM_DEFAULTS); p[k] += k === 3 ? 1 : 0.2;
      const o = runVivid(mid.s, mid.fc, SIZE, p);
      expect(Math.max(...o.map((v, i) => Math.abs(v - ref[i]))), GRADE_PARAM_NAMES[k]).toBeGreaterThan(1e-3);
    }
  });
});

describe('the presets', () => {
  it('are Warm, Vivid and Golden hour in that order, six finite numbers each, vivid first in the effect\'s default', () => {
    expect(GRADE_PRESET_ORDER).toEqual(['warm', 'vivid', 'golden']);
    for (const n of GRADE_PRESET_ORDER) { expect(GRADE_PRESETS[n].length).toBe(GRADE_PARAM_COUNT); for (const v of GRADE_PRESETS[n]) expect(Number.isFinite(v)).toBe(true); }
    const rec = createGradeRecord(); const h = new GradeHost({ record: rec }); h.frame({ effects: { ...NO_EFFECTS, grade: true, vividGrade: true }, env: { sealedInterior: () => false } } as never);
    expect(Array.from(rec.params)).toEqual(Array.from(new Float32Array(GRADE_PRESETS.vivid)));
  });
  it.each(GRADE_PRESET_ORDER)('%s: the shipped GLSL matches the independent mirror, stays inside 0..1 and is brighter, more saturated and warmer than today\'s grade', (name) => {
    const p = GRADE_PRESETS[name];
    let dLum = 0, dSat = 0;
    for (const { s, fc } of PIXELS) {
      const a = runVivid(s, fc, SIZE, p), b = vividMirror(s, fc, SIZE, p);
      for (let i = 0; i < 3; i++) { expect(a[i], `${s}[${i}]`).toBeCloseTo(b[i], 9); expect(a[i]).toBeGreaterThanOrEqual(0); expect(a[i]).toBeLessThanOrEqual(1); }
    }
    // The look, on the mid-tone pixels (not the light source, which both restore to the clipped colour): a sunlit grass-ish tone, a mid grey, a purple.
    for (const k of [1, 2, 3, 4]) {
      const { s, fc } = PIXELS[k];
      const v = runVivid(s, fc, SIZE, p), o = oldGrade(s, fc, SIZE, 1.0, 1.15);
      dLum += lumOf(v) - lumOf(o);
      dSat += (Math.max(...v) - Math.min(...v)) - (Math.max(...o) - Math.min(...o));
    }
    expect(dLum, 'brighter').toBeGreaterThan(0);
    expect(dSat, 'more saturated').toBeGreaterThan(0);
    const hi = PIXELS[5]; // a bright warm tone: the red-to-blue ratio is warmer than today's
    const v = runVivid(hi.s, hi.fc, SIZE, p), o = oldGrade(hi.s, hi.fc, SIZE, 1.0, 1.15);
    expect(v[0] / v[2]).toBeGreaterThan(o[0] / o[2]);
  });
  it('a light source above the ramp restores to the clipped scene colour whatever the preset (the flame core stays a flame core)', () => {
    for (const n of GRADE_PRESET_ORDER) { const o = runVivid([1.9, 1.7, 1.65], [320, 200], SIZE, GRADE_PRESETS[n]); expect(o).toEqual([1, 1, 1]); }
  });
});

describe('the stage path and the inline path draw the same pixel', () => {
  const fogOff = null;
  /** What the inline twin reads: Frame.gradeA.xyz and gradeB.xyz out of packFrame. */
  const inlineArgs = (p: ArrayLike<number>): { pa: number[]; pb: number[]; on: number } => {
    const o = new Float32Array(FRAME_FLOATS);
    packFrame(o, {
      view: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), proj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
      sunDir: [0, 1, 0], sunColor: [1, 1, 1], ambient: [0, 0, 0], objectAmbientScale: 1, fog: fogOff, outputSrgb: true, time: 0, gradeInline: true, gradeWidth: 640, gradeHeight: 400, gradeParams: p,
    } as never);
    const A = FRAME_OFFSET.gradeA, B = FRAME_OFFSET.gradeB;
    return { pa: [o[A], o[A + 1], o[A + 2]], pb: [o[B], o[B + 1], o[B + 2]], on: o[A + 3] };
  };
  /** What the stage's program holds in u_vivA / u_vivB after one frame with these parameters. */
  const stageArgs = (p: ArrayLike<number> | null): { pa: number[]; pb: number[]; on: number } | null => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: [] });
    const stage = createGradeStage(() => true, () => p);
    const ctx = { gl: fake.gl, width: 64, height: 32, color: fake.gl.createTexture()!, depth: null, hdr: false, drawFullscreen: () => {} };
    stage.prepare!(fake.gl, () => {});
    stage.render(ctx as never);
    const ups = fake.log.filter((c) => c.name === 'uniform4f');
    if (ups.length === 0) return null;
    expect(ups.length).toBe(2);
    const a = ups[0].args as unknown as Array<{ name?: string } | number>, b = ups[1].args as unknown as Array<{ name?: string } | number>;
    expect((a[0] as { name: string }).name).toBe('u_vivA'); expect((b[0] as { name: string }).name).toBe('u_vivB');
    return { pa: [a[1], a[2], a[3]] as number[], pb: [b[1], b[2], b[3]] as number[], on: a[4] as number };
  };
  it.each(GRADE_PRESET_ORDER)('%s: the same six numbers reach acGradeVivid on both paths, so the shipped GLSL gives one pixel', (name) => {
    const p = GRADE_PRESETS[name];
    const inl = inlineArgs(p), stg = stageArgs(p)!;
    expect(inl.on).toBe(1); expect(stg.on).toBe(1);
    expect(inl.pa).toEqual(stg.pa);
    expect(inl.pb).toEqual(stg.pb);
    expect([...inl.pa, ...inl.pb]).toEqual(Array.from(new Float32Array(p)));
    for (const { s, fc } of PIXELS) expect(shippedVivid(s, fc, SIZE, inl.pa, inl.pb)).toEqual(shippedVivid(s, fc, SIZE, stg.pa, stg.pb));
  });
  it('the dispatch both programs share, EXECUTED: flag 0 gives the old grade, flag 1 the vivid grade, on every sample pixel', () => {
    const select = glslFunction(GLSL_GRADE_SELECT, {
      fns: { acGradeVivid: (c, fc, size, pa, pb) => shippedVivid(c, fc, size, pa, pb), acGradeCore: (c, fc, size, e, sat) => oldGrade(c as V3, fc as [number, number], size as [number, number], e as number, sat as number) },
    });
    const p = GRADE_PRESETS.golden;
    const ga1 = [p[0], p[1], p[2], 1], gb = [p[3], p[4], p[5], 0], ga0 = [p[0], p[1], p[2], 0];
    for (const { s, fc } of PIXELS) {
      expect(select(s, fc, SIZE, ga0, gb, [1.0, 1.15]), `flag 0 ${s}`).toEqual(oldGrade(s, fc, SIZE, 1.0, 1.15));
      expect(select(s, fc, SIZE, ga1, gb, [1.0, 1.15]), `flag 1 ${s}`).toEqual(runVivid(s, fc, SIZE, p));
      expect(select(s, fc, SIZE, [0, 0, 0, 0], [0, 0, 0, 0], [1.0, 1.15]), `all-zero Frame slots ${s}`).toEqual(oldGrade(s, fc, SIZE, 1.0, 1.15)); // what a frame with the effect off hands the twin
    }
    // control: the two branches differ, so the equalities above could not both hold for a dispatch that ignored the flag
    expect(select(PIXELS[3].s, PIXELS[3].fc, SIZE, ga1, gb, [1.0, 1.15])).not.toEqual(select(PIXELS[3].s, PIXELS[3].fc, SIZE, ga0, gb, [1.0, 1.15]));
  });
  it('the vivid programs route through that dispatch with their own uniforms (stage u_vivA/u_vivB/u_grade, twins u_gradeA/u_gradeB and the plain 1.0, 1.15), and only they carry it', () => {
    expect(GRADE_FRAGMENT_VIVID).toContain(GLSL_GRADE_SELECT);
    expect(GRADE_FRAGMENT_VIVID).toContain('acGradeSelect( s.rgb, gl_FragCoord.xy, vec2( textureSize( u_color, 0 ) ), u_vivA, u_vivB, u_grade )');
    const land = programSources({ partsPerRow: 256, surfacesPerRow: 512 }).find((x) => x.name === 'land')!;
    const twin = gradeTwinVivid(land);
    expect(twin.fragment).toContain(GLSL_GRADE_SELECT);
    // the twin hands the dispatch the Frame block's own flag slots and the plain grade's 1.0, 1.15 (what it computes is executed above; the pixels on a real driver are in tools/lib/acgl2-smoke-page.ts)
    expect(twin.fragment).toMatch(/o_color\.rgb = acGrade(?:Select|Additive)\( o_color\.rgb, gl_FragCoord\.xy, u_detailTiling\.zw, u_gradeA, u_gradeB, vec2\( 1\.0, 1\.15 \)/);
    // the Frame block is the extended one in BOTH stages of the vivid twin, and the plain twin and the stage keep none of it
    expect(twin.vertex).toContain(GLSL_BLOCKS_VIVID); expect(twin.fragment).toContain(GLSL_BLOCKS_VIVID);
    expect(twin.vertex).not.toContain(GLSL_BLOCKS); expect(twin.fragment).not.toContain(GLSL_BLOCKS);
    for (const text of [GRADE_FRAGMENT, gradeTwinFragment(land.fragment), land.vertex, land.fragment]) for (const tok of ['acGradeVivid', 'acGradeSelect', 'u_gradeA', 'u_gradeB', 'u_vivA', 'u_vivB']) expect(text, tok).not.toContain(tok);
  });
  it('every grass program builds a vivid twin that declares the extended Frame block and carries the vivid uniforms in BOTH stages', () => {
    const grass = grassProgramSources(GRASS_ALL_PROGRAMS);
    expect(grass.map((g) => g.name)).toEqual([...GRASS_ALL_PROGRAMS]);
    for (const g of grass) {
      const twin = gradeTwinVivid(g);
      expect(twin.vertex, `${g.name} vertex`).toContain('u_gradeA');
      expect(twin.fragment, `${g.name} fragment`).toContain('u_gradeA');
      expect(twin.vertex, `${g.name} vertex block`).toContain(GLSL_BLOCKS_VIVID);
      expect(twin.fragment, `${g.name} fragment block`).toContain(GLSL_BLOCKS_VIVID);
      expect(twin.fragment, `${g.name} dispatch`).toContain('acGradeSelect(');
      expect(g.fragment, `${g.name} plain source`).not.toContain('u_gradeA'); // the twin adds it, the source never had it
    }
  });
  it('the stage links the vivid program only when asked (once, timed), uploads on change only, and goes back to the plain program with no upload', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: [] });
    let p: ArrayLike<number> | null = null;
    const stage = createGradeStage(() => true, () => p);
    const ctx = { gl: fake.gl, width: 64, height: 32, color: fake.gl.createTexture()!, depth: null, hdr: false, drawFullscreen: () => {} };
    stage.prepare!(fake.gl, () => {});
    const programs = (): number => fake.created('program').length;
    const base = programs();
    for (let i = 0; i < 3; i++) stage.render(ctx as never);
    expect(programs() - base).toBe(0); // key off: only the plain program exists
    expect(stage.vividLinkMs).toBe(0);
    p = GRADE_PRESETS.warm;
    for (let i = 0; i < 5; i++) stage.render(ctx as never);
    expect(programs() - base).toBe(1);
    expect(fake.count('uniform4f')).toBe(2);
    p = GRADE_PRESETS.golden; stage.render(ctx as never); stage.render(ctx as never);
    expect(fake.count('uniform4f')).toBe(4);
    p = null; stage.render(ctx as never); stage.render(ctx as never);
    expect(fake.count('uniform4f')).toBe(4); // the plain program has no vivid uniform to zero
    p = GRADE_PRESETS.golden; stage.render(ctx as never);
    expect(fake.count('uniform4f')).toBe(4); // back on the vivid program, which still holds golden
    expect(programs() - base).toBe(1);
  });
  it('a vivid stage program that fails to link is said once and the stage stays on the plain program', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: [], failLinkContaining: 'u_vivA' });
    const warns: string[] = []; const w = console.warn; console.warn = (m: unknown) => { warns.push(String(m)); };
    try {
      const stage = createGradeStage(() => true, () => GRADE_PRESETS.vivid);
      const ctx = { gl: fake.gl, width: 64, height: 32, color: fake.gl.createTexture()!, depth: null, hdr: false, drawFullscreen: () => {} };
      stage.prepare!(fake.gl, () => {});
      for (let i = 0; i < 4; i++) stage.render(ctx as never);
      expect(warns.filter((m) => m.includes('vivid colour grade program failed')).length).toBe(1);
      expect(fake.count('uniform4f')).toBe(0);
    } finally { console.warn = w; }
  });
});

describe('the host: effect, record, frame input, post chain and the debug knobs', () => {
  const ctx = (grade: boolean, vivid: boolean | undefined, sealed = false) => ({ effects: { ...NO_EFFECTS, grade, ...(vivid === undefined ? {} : { vividGrade: vivid }) }, env: { sealedInterior: () => sealed } }) as never;
  it('vividGrade needs grade: both on = vivid with the Vivid preset; vivid alone, grade alone, or neither = not vivid; the frame clears it', () => {
    const record = createGradeRecord(); const h = new GradeHost({ record });
    h.frame(ctx(true, true)); expect(record.vivid).toBe(true); expect(Array.from(record.params)).toEqual(Array.from(new Float32Array(GRADE_PRESETS.vivid)));
    h.frame(ctx(true, false)); expect(record.vivid).toBe(false);
    h.frame(ctx(false, true)); expect(record.vivid).toBe(false);
    h.frame(ctx(true, undefined)); expect(record.vivid).toBe(false);
    h.frame(ctx(true, true)); h.endFrame(); expect(record.vivid).toBe(false);
  });
  it('a sealed interior keeps the vivid grade (the HDR ceiling is the only thing it drops)', () => {
    const record = createGradeRecord(); const h = new GradeHost({ record });
    h.frame(ctx(true, true, true)); expect([record.on, record.vivid, record.hdrCeiling]).toEqual([true, true, 1]);
  });
  it('preset picks by name or index, overrides sit on top of the preset, reset drops both, bad input is refused', () => {
    const record = createGradeRecord(); const h = new GradeHost({ record });
    const params = (): number[] => { h.frame(ctx(true, true)); return Array.from(record.params); };
    expect(h.setPreset(2)).toBe(true); expect(params()).toEqual(Array.from(new Float32Array(GRADE_PRESETS.golden)));
    expect(h.setPreset('warm')).toBe(true); expect(params()).toEqual(Array.from(new Float32Array(GRADE_PRESETS.warm)));
    expect(h.setOverride(1, 1.6)).toBe(true); const o = params(); expect(o[1]).toBeCloseTo(1.6, 6); expect(o[0]).toBeCloseTo(GRADE_PRESETS.warm[0], 6);
    expect(h.setPreset(1)).toBe(true); expect(params()[1]).toBeCloseTo(1.6, 6); // the override survives a preset change
    expect([h.setPreset(7), h.setPreset(-1), h.setOverride(9, 1), h.setOverride(0, NaN), h.setOverride(0, Infinity)]).toEqual([false, false, false, false, false]);
    h.reset(); expect(params()).toEqual(Array.from(new Float32Array(GRADE_PRESETS.vivid)));
  });
  it('the frame input carries the record\'s parameters only while vivid; the real install wires gfxDebug.set to the preset and the overrides', () => {
    const record = createGradeRecord();
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), grade: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    expect(b.build(true).gradeParams).toBeNull();
    record.vivid = true; record.params.set(GRADE_PRESETS.golden);
    expect(Array.from(b.build(true).gradeParams!)).toEqual(Array.from(new Float32Array(GRADE_PRESETS.golden)));
    record.vivid = false; expect(b.build(true).gradeParams).toBeNull();

    const host = { frameHook: null, frameShed: null } as GfxSceneHost;
    const effects = { ...presetEffects('high') };
    expect(effects.vividGrade).toBe(true);
    const state: GfxState = { chosen: 'high', active: 'high', effects, chosenEffects: effects };
    const controller: GfxController = { get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false };
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: host, controller, env: NULL_ENV, features: [installGrade], debugBag: bag });
    try {
      const tools = bag[GFX_DEBUG_TOOLS] as GfxDebugTools;
      const run = (): number[] => { let seen: number[] = []; host.frameHook!({} as WorldCanvas, () => { seen = Array.from(gradeRecord.params); }); return seen; };
      expect(run()).toEqual(Array.from(new Float32Array(GRADE_PRESETS.vivid)));
      expect(tools.set('gradePreset', 2)).toBe(true);
      expect(run()).toEqual(Array.from(new Float32Array(GRADE_PRESETS.golden)));
      expect(tools.set('gradeWarmth', 5)).toBe(true); expect(tools.set('gradeVignette', 0.4)).toBe(true);
      const o = run(); expect(o[3]).toBe(5); expect(o[5]).toBeCloseTo(0.4, 6); expect(o[0]).toBeCloseTo(GRADE_PRESETS.golden[0], 6);
      expect((tools.info().vividGrade as { preset: string; overrides: Record<string, number> }).preset).toBe('golden');
      expect((tools.info().vividGrade as { overrides: Record<string, number> }).overrides).toEqual({ warmth: 5, vignette: 0.4 });
      expect(tools.set('gradeReset', true)).toBe(true);
      expect(run()).toEqual(Array.from(new Float32Array(GRADE_PRESETS.vivid)));
      expect(tools.info().grade).toEqual({ on: false, hdrCeiling: 1 }); // the existing report is unchanged
    } finally { inst.uninstall(); gradeRecord.on = false; gradeRecord.hdrCeiling = 1; gradeRecord.vivid = false; }
  });
});

describe('the effect key', () => {
  it('is in NO_EFFECTS (off), on in High only, and the record has it off by default', () => {
    expect(NO_EFFECTS.vividGrade).toBe(false);
    expect(presetEffects('high').vividGrade).toBe(true);
    for (const p of ['classic', 'low', 'medium'] as const) expect(presetEffects(p).vividGrade, p).toBe(false);
    expect(createGradeRecord().vivid).toBe(false);
  });
});

describe('KEY OFF = TEXT FOR TEXT: every program the grade touches is what origin/acgl2 (240b3f963) built', () => {
  const golden = JSON.parse(readFileSync(new URL('./fixtures/w1-grade-golden-240b3f963.json', import.meta.url), 'utf8')) as ReturnType<typeof goldenHashes>;
  // The land family's fragment is hashed with the grass placement PR's shared-decode edits undone (tests/_harness/preSharedLandFragment.ts): any OTHER land change still fails.
  // The level 2 water fragment also has the distance-rule PR's anchor lane undone (tests/_harness/preAnchorWater.ts), the foam strength factor (tests/_harness/preFoamStrength.ts) and the ripple footprint filter (tests/_harness/preRippleFilter.ts).
  // Every program also has the hover highlight PR's edits undone first (tests/_harness/preHighlight.ts: the Highlight block, v_hl and the hl* helpers), then the distance-rule fog PR's (tests/_harness/preDistanceFog.ts: the Frame block's fogOrigin, v_fogRel and fragFog).
  const now = goldenHashes((name, fragment) => { const f = preDistanceFog(preHighlight(preMpaDepthCut(preSoftShadow(fragment)))); return /^land/.test(name) ? preSharedLandFragment(preAnchorWater(preFoamStrength(preRippleFilter(f)))) : f; }, (_name, vertex) => preDistanceFog(preHighlight(preMpaDepthCut(vertex))));
  it('the fixture is the full program set: some 20 programs with twins, and a vertex, fragment and (when graded) twin hash each', () => {
    expect(Object.keys(golden.programs).length).toBeGreaterThan(20);
    expect(Object.values(golden.programs).filter((x) => x.tf !== undefined).length).toBeGreaterThanOrEqual(20);
  });
  it('every program\'s vertex and fragment source, every grade twin fragment, the stage fragment and the shared grade maths hash to the pre-W1 value', () => {
    expect(now.core).toBe(golden.core);
    expect(now.stage).toBe(golden.stage);
    expect(Object.keys(now.programs).sort()).toEqual(Object.keys(golden.programs).sort());
    for (const [name, g] of Object.entries(golden.programs)) {
      if (name === 'sky') continue; // the one intentional deviation, pinned exactly by the next test
      expect(now.programs[name], name).toEqual(g);
    }
  });
  // THE ONE INTENTIONAL DEVIATION (PR #861, the moon box): the current sky fragment with the moon-box edits undone (tests/_harness/preMoonBoxSky.ts) must hash to the pre-W1 fragment and twin,
  // so any OTHER change to the sky source still fails here.
  const skySrc = programSources({ multiDraw: false } as never).find((x) => x.name === 'sky')!;
  it('sky: the current fragment, the moon-box edits undone, is text for text the pre-W1 fragment and plain twin; its vertex stage is unchanged', () => {
    const g = golden.programs.sky;
    expect(now.programs.sky.v).toBe(g.v);
    const pre = preMoonBoxSky(preDistanceFog(skySrc.fragment));
    expect(sha(pre)).toBe(g.f);
    expect(sha(gradeTwinFragment(pre))).toBe(g.tf);
  });
  it('sky, control: any other edit to the sky fragment still fails that comparison (one changed line outside the moon-box edits)', () => {
    const edited = skySrc.fragment.replace('float thin = 0.0;', 'float thin = 0.0001;');
    expect(edited).not.toBe(skySrc.fragment);
    expect(sha(preMoonBoxSky(edited))).not.toBe(golden.programs.sky.f);
  });
  it('control: a changed source would fail that comparison (the vivid twin hashes differently from the plain one)', () => {
    const land = programSources({ partsPerRow: 256, surfacesPerRow: 512 }).find((x) => x.name === 'land')!;
    expect(hasGradeTwin('land')).toBe(true);
    expect(gradeTwinVivid(land).fragment).not.toBe(gradeTwinFragment(land.fragment));
    expect(GRADE_FRAGMENT_VIVID).not.toBe(GRADE_FRAGMENT);
  });
  /** Every shader source a real Acgl2 hands to the GL (fake context), hashed. */
  const compiled = (setup: (a: Acgl2) => void): { sources: string[]; a: Acgl2; fake: ReturnType<typeof createFakeGl> } => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const a = new Acgl2({ gl: fake.gl }); a.finishPrograms();
    setup(a);
    for (let i = 0; i < 8 && a.gradeInlineState() !== 'ready'; i++) { /* poll */ }
    const sources = fake.log.filter((c) => c.name === 'shaderSource').map((c) => String(c.args[1]));
    return { sources, a, fake };
  };
  const sha = (x: string): string => createHash('sha256').update(x).digest('hex');
  it('on a real Acgl2 with the inline grade asked and the key off, every grade twin is the plain twin of a base program (the pre-W1 builder), the vertex stages are base vertex stages, and no vivid text exists', () => {
    const { sources, a } = compiled(() => {});
    expect(a.gradeInlineState()).toBe('ready');
    expect(sources.length).toBeGreaterThan(30);
    for (const x of sources) for (const tok of ['acGradeVivid', 'u_gradeA', 'u_gradeB']) expect(x.includes(tok), tok).toBe(false);
    const twins = sources.filter((x) => x.includes('void acBaseMain'));
    const bases = sources.filter((x) => !x.includes('void acBaseMain') && x.includes('void main()') && x.includes('o_color'));
    expect(twins.length).toBeGreaterThanOrEqual(5);
    const plainTwinOf = new Set(bases.map((f) => { try { return gradeTwinFragment(f); } catch { return ''; } }));
    for (const x of twins) expect(plainTwinOf.has(x), 'a twin that is not the pre-W1 twin of any base program').toBe(true);
  });
  it('asking for the vivid grade builds the vivid twins (the extended Frame block, acGradeVivid) BESIDE the plain twins; turning it off frees the vivid ones and compiles nothing', () => {
    const on = compiled((a) => { (a.post as { gradeParams: ArrayLike<number> | null }).gradeParams = GRADE_PRESETS.vivid; });
    const vividSrc = on.sources.filter((x) => x.includes('acGradeVivid'));
    expect(vividSrc.length).toBeGreaterThanOrEqual(5);
    for (const x of vividSrc) expect(x.includes('vec4 u_gradeA;')).toBe(true);
    expect(on.sources.filter((x) => x.includes('void acBaseMain') && !x.includes('acGradeVivid')).length).toBeGreaterThanOrEqual(5); // the plain twins are held beside them
    expect(on.a.vividLinkMs).toBeGreaterThanOrEqual(0);
    const before = on.fake.log.filter((c) => c.name === 'shaderSource').length;
    (on.a.post as { gradeParams: ArrayLike<number> | null }).gradeParams = null;
    expect(on.a.gradeInlineState()).toBe('ready');
    expect(on.fake.log.filter((c) => c.name === 'shaderSource').length).toBe(before); // no recompile on the way back
  });
  describe('a toggle never shows an ungraded frame on the inline path', () => {
    type Priv = { programs: ProgramSet; gradeApply(on: boolean): void };
    const make = () => {
      const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float', 'KHR_parallel_shader_compile'] });
      const a = new Acgl2({ gl: fake.gl }); a.finishPrograms();
      const priv = a as unknown as Priv;
      const setParams = (v: ArrayLike<number> | null): void => { (a.post as { gradeParams: ArrayLike<number> | null }).gradeParams = v; };
      /** One host frame: the poll, then the bind the frame does. */
      const frame = (): { state: string; bound: unknown } => { const state = a.gradeInlineState(); priv.gradeApply(state === 'ready'); return { state, bound: priv.programs.programs.get('land')!.handle }; };
      for (let i = 0; i < 6 && a.gradeInlineState() !== 'ready'; i++) { /* poll */ }
      const m = priv.programs.programs;
      return { fake, a, priv, setParams, frame, plain: m.twins.get('land')!.handle, ungraded: Map.prototype.get.call(m, 'land').handle };
    };
    it('key on: until the vivid twins report linked every frame binds the plain GRADED twin (state ready, never the ungraded program), then the vivid twin; key off: the plain twin again at once, no recompile', () => {
      const t = make();
      expect(t.frame().bound).toBe(t.plain);
      t.fake.setOptions({ completion: () => false });
      t.setParams(GRADE_PRESETS.vivid);
      for (let i = 0; i < 4; i++) {
        const f = t.frame();
        expect(f.state).toBe('ready');
        expect(f.bound).toBe(t.plain);
        expect(f.bound).not.toBe(t.ungraded);
      }
      t.fake.setOptions({ completion: () => true });
      const f = t.frame();
      expect(f.state).toBe('ready');
      const vivid = t.priv.programs.programs.vividTwins.get('land')!.handle;
      expect(f.bound).toBe(vivid);
      const before = t.fake.log.filter((c) => c.name === 'shaderSource').length;
      t.setParams(null);
      const g = t.frame();
      expect([g.state, g.bound]).toEqual(['ready', t.plain]);
      expect(t.fake.log.filter((c) => c.name === 'shaderSource').length).toBe(before);
    });
    type Live = { programs: ProgramSet; swaySet: ProgramSet | null; gradeApply(on: boolean): void; swayProgramsReady(fade: boolean): boolean };
    const live = (extra: Record<string, unknown> = {}) => {
      const r = rig({}, { canvasSamples: 4, extensions: ['EXT_color_buffer_float', 'KHR_parallel_shader_compile'], ...extra });
      const priv = r.a as unknown as Live;
      const setParams = (v: ArrayLike<number> | null): void => { (r.a.post as { gradeParams: ArrayLike<number> | null }).gradeParams = v; };
      const frame = (): { state: string; bound: unknown } => { const state = r.a.gradeInlineState(); priv.gradeApply(state === 'ready'); return { state, bound: priv.programs.programs.get('mesh')!.handle }; };
      return { r, priv, setParams, frame };
    };
    it('after restoreContext with the effect on, the plain twin grades until every set reports vividLinked, then the vivid twin binds', () => {
      const t = live();
      t.setParams(GRADE_PRESETS.vivid);
      for (let i = 0; i < 4; i++) t.frame();
      const n = t.priv.programs.programs.twins.size;
      expect(n).toBeGreaterThan(0);
      expect(t.priv.programs.programs.get('mesh')!.handle).toBe(t.priv.programs.programs.vividTwins.get('mesh')!.handle);
      t.r.a.restoreContext(); t.r.a.finishPrograms();
      // the first poll sees only the first n completion queries true: the plain twins finish, the vivid ones are still running; later polls see none
      let q = 0; t.r.fake.setOptions({ completion: () => ++q <= n });
      for (let i = 0; i < 3; i++) {
        const f = t.frame();
        if (i === 0) t.r.fake.setOptions({ completion: () => false });
        expect(f.state).toBe('ready');
        expect(f.bound).toBe(t.priv.programs.programs.twins.get('mesh')!.handle);
        expect(t.priv.programs.programs.useVivid).toBe(false);
      }
      t.r.fake.setOptions({ completion: () => true });
      const f = t.frame();
      expect([f.state, f.bound]).toEqual(['ready', t.priv.programs.programs.vividTwins.get('mesh')!.handle]);
    });
    /** Per-program control of the parallel-compile flag: while `held.on`, every program built from vivid-twin text reports its link still running, the plain ones finish. */
    const holdVivid = (fake: ReturnType<typeof createFakeGl>): { on: boolean } => {
      const held = { on: false };
      const gl = fake.gl as unknown as Record<string, (...a: unknown[]) => unknown>;
      const vividShader = new Set<unknown>(); const vividProgram = new Set<unknown>();
      const shaderSource = gl.shaderSource, attachShader = gl.attachShader, getProgramParameter = gl.getProgramParameter;
      gl.shaderSource = (sh, src) => { if (String(src).includes('acGradeVivid')) vividShader.add(sh); return shaderSource.call(fake.gl, sh, src); };
      gl.attachShader = (pr, sh) => { if (vividShader.has(sh)) vividProgram.add(pr); return attachShader.call(fake.gl, pr, sh); };
      gl.getProgramParameter = (pr, pname) => (held.on && vividProgram.has(pr) && pname === 0x91B1 ? false : getProgramParameter.call(fake.gl, pr, pname));
      return held;
    };
    it('restoreContext clears a stale vividActive: a set made while the main set\'s vivid links are pending is not held back for them, and nothing binds vivid until every set has linked', () => {
      const t = live();
      const held = holdVivid(t.r.fake);
      t.setParams(GRADE_PRESETS.vivid);
      for (let i = 0; i < 4; i++) t.frame();
      expect(t.priv.programs.programs.useVivid).toBe(true); // vividActive is set going into the restore
      held.on = true;
      t.r.a.restoreContext(); t.r.a.finishPrograms();
      for (let i = 0; i < 3; i++) { const f = t.frame(); expect([f.state, t.priv.programs.programs.useVivid]).toEqual(['ready', false]); }
      let guard = 0;
      while (!t.priv.swayProgramsReady(false) && guard++ < 6) t.frame(); // a stale vividActive would wait here for the vivid links that are held
      expect(t.priv.swayProgramsReady(false)).toBe(true);
      const sway = t.priv.swaySet!;
      expect([sway.programs.useVivid, t.priv.programs.programs.useVivid]).toEqual([false, false]);
      expect(sway.programs.get('meshSway')!.handle).toBe(sway.programs.twins.get('meshSway')!.handle);
      held.on = false;
      for (let i = 0; i < 3; i++) t.frame();
      expect([sway.programs.useVivid, t.priv.programs.programs.useVivid]).toEqual([true, true]);
    });
    it('switching multidraw on while the vivid grade is bound unbinds it at once (the plain twin grades), and binds it again when the new programs have linked theirs', () => {
      const t = live({ extensions: ['EXT_color_buffer_float', 'KHR_parallel_shader_compile', 'WEBGL_multi_draw'] });
      t.setParams(GRADE_PRESETS.vivid);
      for (let i = 0; i < 4; i++) t.frame();
      const m = t.priv.programs.programs;
      expect(m.useVivid).toBe(true);
      expect(m.get('mesh')!.handle).toBe(m.vividTwins.get('mesh')!.handle);
      t.r.a.setExecutorOptions({ multidraw: true });
      expect(t.priv.programs.programs.useVivid).toBe(false);
      expect(m.get('mesh')!.handle).toBe(m.twins.get('mesh')!.handle);
      t.r.a.finishPrograms();
      let f = t.frame();
      for (let i = 0; i < 3; i++) f = t.frame();
      expect(f.state).toBe('ready');
      expect(m.useVivid).toBe(true);
      expect(m.get('mesh')!.handle).toBe(m.vividTwins.get('mesh')!.handle);
    });
    it('a vivid failure latched before restoreContext is cleared by it: the vivid twins are tried again on the new context', () => {
      const warn = console.warn; const warns: string[] = []; console.warn = (m: unknown) => { warns.push(String(m)); };
      try {
        const t = live({ failLinkContaining: 'acGradeVivid' });
        t.setParams(GRADE_PRESETS.vivid);
        for (let i = 0; i < 6; i++) t.frame();
        expect(warns.filter((m) => m.includes('vivid colour grade programs failed')).length).toBe(1);
        expect(t.priv.programs.programs.useVivid).toBe(false);
        t.r.fake.setOptions({ failLinkContaining: 'no-such-text' });
        t.r.a.restoreContext(); t.r.a.finishPrograms();
        let f = t.frame();
        for (let i = 0; i < 4; i++) f = t.frame();
        expect([f.state, f.bound]).toEqual(['ready', t.priv.programs.programs.vividTwins.get('mesh')!.handle]);
        expect(warns.filter((m) => m.includes('vivid colour grade programs failed')).length).toBe(1);
      } finally { console.warn = warn; }
    });
    it('a sway set made after the vivid grade went active is held back until its own vivid twins link, then joins them (no set draws plain beside vivid ones)', () => {
      const t = live();
      t.setParams(GRADE_PRESETS.vivid);
      for (let i = 0; i < 4; i++) t.frame();
      expect(t.priv.programs.programs.useVivid).toBe(true);
      t.r.fake.setOptions({ completion: () => false });
      expect(t.priv.swayProgramsReady(false)).toBe(false); // the sway set is made, every link running
      for (let i = 0; i < 3; i++) { t.frame(); expect(t.priv.swayProgramsReady(false)).toBe(false); }
      t.r.fake.setOptions({ completion: () => true });
      let guard = 0;
      while (!t.priv.swayProgramsReady(false) && guard++ < 6) t.frame();
      const sway = t.priv.swaySet!;
      expect(sway.programs.useVivid).toBe(true);
      expect(sway.programs.get('meshSway')!.handle).toBe(sway.programs.vividTwins.get('meshSway')!.handle);
      expect(t.priv.programs.programs.useVivid).toBe(true);
    });
    it('the pipeline table is rebuilt over the vivid twin when it binds and over the plain twin when it goes off (the table holds program handles)', () => {
      const t = make();
      t.setParams(GRADE_PRESETS.vivid);
      for (let i = 0; i < 4; i++) t.frame();
      expect(t.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(t.priv.programs.programs.vividTwins.get('mesh')!.handle);
      t.setParams(null);
      t.frame();
      expect(t.a.standardPipelines()![PIPE_MESH_OPAQUE].program.handle).toBe(t.priv.programs.programs.twins.get('mesh')!.handle);
    });
  });
  it('a vivid twin that fails to link turns the vivid grade off with one log line, leaves the plain inline grade working and the instance healthy', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'], failLinkContaining: 'acGradeVivid' });
    const warns: string[] = []; const w = console.warn; console.warn = (m: unknown) => { warns.push(String(m)); };
    try {
      const a = new Acgl2({ gl: fake.gl }); a.finishPrograms();
      (a.post as { gradeParams: ArrayLike<number> | null }).gradeParams = GRADE_PRESETS.vivid;
      let st = a.gradeInlineState();
      for (let i = 0; i < 12 && st !== 'ready'; i++) st = a.gradeInlineState();
      expect(st).toBe('ready');
      expect(warns.filter((m) => m.includes('vivid colour grade programs failed')).length).toBe(1);
      expect(warns.filter((m) => m.includes('inline colour grade programs failed')).length).toBe(0); // the plain grade did not fail
    } finally { console.warn = w; }
  });
});
