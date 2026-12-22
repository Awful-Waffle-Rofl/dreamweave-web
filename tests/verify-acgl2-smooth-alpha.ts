/**
 * acgl2 smoothed alpha-test edges (Enhanced effect `smoothAlphaTest`): the clip-map (alpha-tested) surfaces cut out with alpha-to-coverage whose coverage is the mean of the foliage ramp at four
 * sub-pixel alpha taps. Each link is pinned by what it DOES, not by the text that makes it:
 *   1. the pure part of the coverage (`a2cSmoothMean`), the shipped GLSL run numerically against hand-worked values and against the ramp it averages;
 *   2. the pipeline table: `makeA2cPipelines(.., PASS_CLIP_A2C_SMOOTH)` differs from the foliage table in the pass and nothing else;
 *   3. the real frame path (`Acgl2.beginFrame` / `drawOpaque` on the fake GL): which `u_pass` the clip draw uses for every combination of `smoothAlphaTest`, `foliageA2c` and `multiPassAlpha`
 *      (multiPassAlpha wins; the smoothed pass wins over the single-tap ramp), the multisample requirement, and the mips following the effect;
 *   4. the host: the record, the frame input and the installer carry the switch independently of `foliage`;
 *   5. the presets are pinned in verify-dreamweave-gfx-settings.ts.
 * The four taps themselves (a texture read in a fragment shader) cannot run under the fake GL: the programs are compiled by tools/glsl-compile-check.ts and the look is checked live.
 */
import { describe, expect, it } from 'vitest';
import { REC_INTS, type ExecContext, type ExecPipeline } from '../packages/acgl2/src/draw/Executor.js';
import { PIPELINE_COUNT, PIPE_CELL_CLIP, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, makeA2cPipelines } from '../packages/acgl2/src/draw/Pipelines.js';
import { A2C_SMOOTH_TAPS, GLSL_A2C_COVERAGE, PASS_CLIP_A2C, PASS_CLIP_A2C_SMOOTH } from '../packages/acgl2/src/shaders/common.js';
import { retailDetailColor } from '../packages/acgl2/src/shaders/detailMirror.js';
import { createFoliageRecord } from '../packages/world-geom/src/records/foliage.js';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { FoliageHost, installFoliage } from '../packages/renderer/src/dreamweave/acgl2/foliageHost.ts';
import { MultiPassAlphaHost } from '../packages/renderer/src/dreamweave/acgl2/multiPassAlphaHost.ts';
import { createGfxSettings, GFX_STORAGE_KEY } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { glslFunction } from './_harness/glslEval.ts';
import { preSmoothAlpha } from './_harness/preSmoothAlpha.ts';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { addChain, addMesh, blockId, frame, matrix, rig as worldRig } from './_harness/acgl2WorldRig.ts';

// ------------------------------------------------------------------------------------------------------------------------------------------------
// 1. the coverage

describe('the smoothed coverage (shipped GLSL, run numerically)', () => {
  const between = (a: string, b: string): string => GLSL_A2C_COVERAGE.slice(GLSL_A2C_COVERAGE.indexOf(a), GLSL_A2C_COVERAGE.indexOf(b));
  const ramp = glslFunction(between('float a2cRamp', 'float a2cCoverage'));
  const mean = glslFunction(between('float a2cSmoothMean', 'float a2cSmoothCoverage'), { fns: { a2cRamp: ramp } });
  const REF = 200 / 255;

  it('is the mean of the ramp at the four taps, each tap with its own width (hand-worked: 0.5, 0.75, 1, 0 over a width of 0.1 is 0.5625)', () => {
    expect(mean(REF, REF + 0.025, REF + 0.3, REF - 0.3, 0.1, 0.1, 0.1, 0.1, REF)).toBeCloseTo(0.5625, 9);
    // per-tap widths, every tap off the reference by its own amount over its own width: 0.75, 0.1, 0.75, 0.2 (a width taken from the wrong tap changes the mean)
    expect(mean(REF + 0.05, REF - 0.02, REF + 0.01, REF - 0.03, 0.2, 0.05, 0.04, 0.1, REF)).toBeCloseTo((0.75 + 0.1 + 0.75 + 0.2) / 4, 9);
  });

  it('is 1 where all four taps are solid, 0 where none passes, and a flat quad (width 0) is a step at the reference through the ramp\'s floor', () => {
    expect(mean(1, 1, 1, 1, 0, 0, 0, 0, REF)).toBe(1);
    expect(mean(0, 0, 0, 0, 0.3, 0.3, 0.3, 0.3, REF)).toBe(0);
    expect(mean(REF + 1e-3, REF + 1e-3, REF - 1e-3, REF - 1e-3, 0, 0, 0, 0, REF)).toBeCloseTo(0.5, 9);
  });

  it('takes quarter steps where the single-tap ramp takes one jump: an edge that crosses the reference between the taps gives 0.25, 0.5 and 0.75, a lone tap gives only 0 or 1', () => {
    const w = 0; // an edge sharper than a pixel: each tap is a step
    const steps = [0, 1, 2, 3, 4].map((k) => mean(...([0, 1, 2, 3].map((i) => (i < k ? 1 : 0)) as [number, number, number, number]), w, w, w, w, REF) as number);
    expect(steps).toEqual([0, 0.25, 0.5, 0.75, 1]);
    expect(ramp(1, REF, 0)).toBe(1); // control: one tap alone is all or nothing
    expect(ramp(0, REF, 0)).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------------
// 1b. the taps: the geometry, and the shipped `a2cSmoothCoverage` run against a stub sampler

describe('the four taps', () => {
  const between = (a: string, b: string): string => GLSL_A2C_COVERAGE.slice(GLSL_A2C_COVERAGE.indexOf(a), b ? GLSL_A2C_COVERAGE.indexOf(b) : undefined);
  const ramp = glslFunction(between('float a2cRamp', 'float a2cCoverage'));
  const mean = glslFunction(between('float a2cSmoothMean', 'float a2cSmoothCoverage'), { fns: { a2cRamp: ramp } });

  it('are the tuned rotated grid, their mean is the fragment\'s own uv (zero on both axes), each lies within half a pixel of it, and no two share a row or a column', () => {
    expect(A2C_SMOOTH_TAPS).toEqual([[-0.375, -0.125], [0.125, -0.375], [0.375, 0.125], [-0.125, 0.375]]);
    expect(A2C_SMOOTH_TAPS.reduce((a, t) => a + t[0], 0)).toBeCloseTo(0, 12);
    expect(A2C_SMOOTH_TAPS.reduce((a, t) => a + t[1], 0)).toBeCloseTo(0, 12);
    for (const t of A2C_SMOOTH_TAPS) { expect(Math.abs(t[0])).toBeLessThanOrEqual(0.5); expect(Math.abs(t[1])).toBeLessThanOrEqual(0.5); }
    expect(new Set(A2C_SMOOTH_TAPS.map((t) => t[0])).size).toBe(4);
    expect(new Set(A2C_SMOOTH_TAPS.map((t) => t[1])).size).toBe(4);
  });

  // The shipped GLSL function, with the texture read, the derivatives and fwidth as stubs. One uv step per pixel is DX in x and DY in y (different, so an x/y mix-up shows).
  const DX = 0.01, DY = 0.02, U0 = 0.5, V0 = 0.25, LAYER = 3, BIAS = 1.5;
  // A linear ramp through the fragment's own uv, with DIFFERENT slopes in u and v so the four taps read four different alphas (offsets -0.1, -0.175, +0.1, +0.175 round 0.6): a test where two taps
  // read the same alpha cannot tell them apart, and a width or a value taken from the wrong tap would pass.
  const alphaAt = (u: number, v: number): number => 0.6 + 10 * (u - U0) + 25 * (v - V0);
  const run = (ref: number, width: (a: number) => number): { cov: number; calls: Array<{ p: number[]; bias: number; tex: number }> } => {
    const calls: Array<{ p: number[]; bias: number; tex: number }> = [];
    const fn = glslFunction(between('float a2cSmoothCoverage', ''), {
      fns: {
        dFdx: () => [DX, 0], dFdy: () => [0, DY],
        texture: (tex, p, bias) => { calls.push({ tex: tex as number, p: [...(p as number[])], bias: bias as number }); return [0, 0, 0, alphaAt((p as number[])[0], (p as number[])[1])]; },
        fwidth: (a) => width(a as number),
        a2cSmoothMean: mean,
      },
    });
    return { cov: fn(7, [U0, V0], LAYER, BIAS, ref) as number, calls };
  };

  it('the stub ramp gives the four taps four DIFFERENT alphas (the premise of the two tests below)', () => {
    const a = A2C_SMOOTH_TAPS.map((t) => alphaAt(U0 + t[0] * DX, V0 + t[1] * DY));
    expect(new Set(a.map((x) => x.toFixed(9))).size).toBe(4);
  });

  it('reads the four taps in order at uv + x * dFdx + y * dFdy, on the given layer and with the given bias (a swapped offset component, layer or bias argument fails here)', () => {
    const { calls } = run(0.6, () => 0.5);
    expect(calls).toHaveLength(4);
    calls.forEach((c, i) => {
      const t = A2C_SMOOTH_TAPS[i];
      expect(c.p[0]).toBeCloseTo(U0 + t[0] * DX, 12);
      expect(c.p[1]).toBeCloseTo(V0 + t[1] * DY, 12);
      expect(c.p[2]).toBe(LAYER);
      expect(c.bias).toBe(BIAS);
      expect(c.tex).toBe(7);
    });
  });

  it('a straight edge through the fragment\'s own alpha gets half coverage (a linear alpha ramp, the reference its own value at the centre, no tap clipped)', () => {
    expect(run(alphaAt(U0, V0), () => 0.5).cov).toBeCloseTo(0.5, 12); // width 0.5: no tap is clipped (the largest offset is 0.175)
  });

  it('equals the mean of the ramp over the four taps, each with its own fwidth (the width of a tap follows that tap\'s alpha), for a reference off the centre', () => {
    const w = (a: number): number => 0.3 + a; // every tap's width differs, and no tap is clipped (|a - ref| / w stays under 0.5), so a width from the wrong tap changes the mean
    const ref = alphaAt(U0, V0) + 0.04;
    const want = A2C_SMOOTH_TAPS.map((t) => { const a = alphaAt(U0 + t[0] * DX, V0 + t[1] * DY); return Math.min(1, Math.max(0, (a - ref) / Math.max(w(a), 1e-4) + 0.5)); }).reduce((x, y) => x + y, 0) / 4;
    expect(want).toBeGreaterThan(0.05); expect(want).toBeLessThan(0.95); // not a saturated case: the widths matter
    expect(run(ref, w).cov).toBeCloseTo(want, 12);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------------
// 2. the pipeline table

describe('makeA2cPipelines with the smoothed pass', () => {
  const gl = createFakeGl().gl;
  const prog = (name: string) => ({ name, handle: { name } as unknown as WebGLProgram, uDraw: {} as unknown as WebGLUniformLocation, uMultiPart: {} as unknown as WebGLUniformLocation, uPass: {} as unknown as WebGLUniformLocation });
  const std: ExecPipeline[] = Array.from({ length: PIPELINE_COUNT }, (_, i) => ({
    program: prog(`p${i % 3}`), programMulti: prog(`m${i % 3}`), depthTest: true, depthWrite: true, depthFunc: gl.LESS, cullBack: true, colorWrite: true, pass: i === PIPE_MESH_CLIP || i === PIPE_CELL_CLIP ? 1 : 0,
    blend: i === PIPE_MESH_CLIP || i === PIPE_CELL_CLIP ? { src: gl.ONE, dst: gl.ONE_MINUS_SRC_ALPHA } : null,
  } as ExecPipeline));

  it('the pass numbers are distinct and the default pass is still the foliage ramp', () => {
    expect(PASS_CLIP_A2C_SMOOTH).not.toBe(PASS_CLIP_A2C);
    expect(makeA2cPipelines(gl, std)[PIPE_MESH_CLIP].pass).toBe(PASS_CLIP_A2C);
  });

  it('differs from the foliage table in the pass of the mesh and cell clip pipelines and in nothing else', () => {
    const ramp = makeA2cPipelines(gl, std), smooth = makeA2cPipelines(gl, std, PASS_CLIP_A2C_SMOOTH);
    expect(smooth).toHaveLength(PIPELINE_COUNT);
    for (let i = 0; i < PIPELINE_COUNT; i++) {
      if (i === PIPE_MESH_CLIP || i === PIPE_CELL_CLIP) {
        expect(smooth[i].pass, `pipeline ${i}`).toBe(PASS_CLIP_A2C_SMOOTH);
        expect({ ...smooth[i], pass: 0 }, `pipeline ${i}`).toEqual({ ...ramp[i], pass: 0 });
        expect(smooth[i].alphaToCoverage).toBe(true);
      } else {
        expect(smooth[i], `pipeline ${i}`).toBe(std[i]);
      }
    }
  });
});

describe('the detail path under the smoothed pass', () => {
  it('keeps the base draw\'s alpha test under pass 4 as under passes 1 and 3 (JS mirror of retailColorDetailCeil)', () => {
    const d: [number, number, number, number] = [1, 1, 1, 0.1]; // detail alpha below the 0.5 reference
    const one = retailDetailColor([0.5, 0.5, 0.5], [1, 1, 1], 0, 0, [0, 0, 0], d, 0.5, 1);
    expect(retailDetailColor([0.5, 0.5, 0.5], [1, 1, 1], 0, 0, [0, 0, 0], d, 0.5, PASS_CLIP_A2C_SMOOTH)).toEqual(one);
    expect(retailDetailColor([0.5, 0.5, 0.5], [1, 1, 1], 0, 0, [0, 0, 0], d, 0.5, 2)).not.toEqual(one); // control: the alpha pass takes the detail
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------------
// 3. the real frame path

describe('the real frame path', () => {
  const A2C = 0x809e;
  const TARGET = { framebuffer: null, width: 64, height: 64 };
  type Opts = { foliage?: boolean; smooth?: boolean; mpa?: boolean; target?: { framebuffer: null; width: number; height: number; samples?: number }; framebufferSamples?: number };

  function drawFrame(opts: Opts) {
    const r = worldRig({});
    r.fake.setOptions({ framebufferSamples: opts.framebufferSamples ?? 4 });
    const s0 = r.w.addBlock(blockId(0, 0));
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP], { radius: 2 })]);
    const m = matrix(96, 2, 96);
    r.w.addPart(s0, chain, m, m[12], m[13], m[14]);
    r.a.beginFrame({ ...frame([96, 30, -250]), foliageA2c: opts.foliage, smoothAlphaTest: opts.smooth, multiPassAlpha: opts.mpa });
    const from = r.fake.log.length;
    r.a.drawOpaque(opts.target ?? { ...TARGET, samples: 4 });
    const log = r.fake.since(from);
    const ctx = (r.a as unknown as { execCtx: ExecContext }).execCtx;
    return { r, ctx, passes: new Set(log.filter((c) => c.name === 'uniform1i').map((c) => c.args[1])), a2c: log.filter((c) => (c.name === 'enable' || c.name === 'disable') && c.args[0] === A2C).map((c) => c.name) };
  }

  it('the world has a clip record to draw (so the checks below look at something)', () => {
    const o = drawFrame({});
    let clip = 0;
    for (let k = 0; k < o.r.w.opaqueCount; k++) if (o.r.w.opaqueList[k * REC_INTS] === PIPE_MESH_CLIP) clip++;
    expect(clip).toBeGreaterThan(0);
  });

  it('off (omitted or false): the standard table, the clip draw is pass 1, nothing is smoothed', () => {
    for (const o of [drawFrame({}), drawFrame({ smooth: false })]) {
      expect(o.ctx.pipelines).toBe(o.r.a.standardPipelines());
      expect(o.passes.has(1)).toBe(true);
      expect(o.passes.has(PASS_CLIP_A2C_SMOOTH)).toBe(false);
      expect(o.r.a.foliage.smoothLists).toBe(0);
    }
  });

  it('smoothAlphaTest alone, into a multisampled target: the clip draw is the smoothed pass with alpha-to-coverage on and the coverage mips in force, with the foliage effect off', () => {
    const o = drawFrame({ smooth: true });
    expect(o.passes.has(PASS_CLIP_A2C_SMOOTH)).toBe(true);
    expect(o.passes.has(PASS_CLIP_A2C)).toBe(false);
    expect(o.passes.has(1)).toBe(false);
    expect(o.a2c).toContain('enable');
    expect(o.a2c[o.a2c.length - 1]).toBe('disable');
    expect(o.r.a.foliage.smoothLists).toBe(1);
    expect(o.r.a.textures!.coverageMips).toBe(true);
  });

  it('control: foliage alone is still the single-tap ramp (pass 3), so the cases around it are looking at the right switch', () => {
    const o = drawFrame({ foliage: true });
    expect(o.passes.has(PASS_CLIP_A2C)).toBe(true);
    expect(o.passes.has(PASS_CLIP_A2C_SMOOTH)).toBe(false);
    expect(o.r.a.foliage.smoothLists).toBe(0);
  });

  it('both foliage and smoothAlphaTest on: the smoothed pass is the one drawn (it is that edge, refined), never the single-tap ramp', () => {
    const o = drawFrame({ foliage: true, smooth: true });
    expect(o.passes.has(PASS_CLIP_A2C_SMOOTH)).toBe(true);
    expect(o.passes.has(PASS_CLIP_A2C)).toBe(false);
    expect(o.r.a.foliage.a2cLists).toBe(1);
    expect(o.r.a.foliage.smoothLists).toBe(1);
  });

  it('multiPassAlpha wins when both are on: the blended clip table draws, no alpha-to-coverage, no smoothed pass, no coverage mips', () => {
    const o = drawFrame({ smooth: true, mpa: true });
    expect(o.r.a.multiPassAlphaStats.lists).toBe(1);
    expect(o.passes.has(PASS_CLIP_A2C_SMOOTH)).toBe(false);
    expect(o.passes.has(PASS_CLIP_A2C)).toBe(false);
    expect(o.a2c).not.toContain('enable');
    expect(o.r.a.foliage.smoothLists).toBe(0);
    expect(o.r.a.textures!.coverageMips).toBe(false);
    const both = drawFrame({ foliage: true, smooth: true, mpa: true });
    expect(both.r.a.multiPassAlphaStats.lists).toBe(1);
    expect(both.passes.has(PASS_CLIP_A2C_SMOOTH)).toBe(false);
  });

  it('into ONE sample (no MSAA): the standard hard test, no alpha-to-coverage, nothing counted as smoothed; the mips still follow the effect', () => {
    const o = drawFrame({ smooth: true, framebufferSamples: 0, target: TARGET });
    expect(o.ctx.pipelines).toBe(o.r.a.standardPipelines());
    expect(o.passes.has(PASS_CLIP_A2C_SMOOTH)).toBe(false);
    expect(o.a2c).not.toContain('enable');
    expect(o.r.a.foliage.noSamples).toBe(1);
    expect(o.r.a.foliage.smoothLists).toBe(0);
    expect(o.r.a.textures!.coverageMips).toBe(true);
  });

  it('a stored High with a multiPassAlpha override, through the settings store, the two hosts and the frame input: both effects reach the frame and the MPA table is the one drawn (no pass 4, no alpha-to-coverage)', () => {
    class Mem { m = new Map<string, string>(); get length() { return this.m.size; } clear() { this.m.clear(); } getItem(k: string) { return this.m.get(k) ?? null; } key(i: number) { return [...this.m.keys()][i] ?? null; } removeItem(k: string) { this.m.delete(k); } setItem(k: string, v: string) { this.m.set(k, v); } }
    const st = new Mem();
    st.setItem(GFX_STORAGE_KEY, JSON.stringify({ chosen: 'high', overrides: { multiPassAlpha: true } }));
    const effects = createGfxSettings({ storage: st as unknown as Storage, url: 'https://dw.example/play?gfx' }).get().effects;
    expect([effects.smoothAlphaTest, effects.multiPassAlpha]).toEqual([true, true]);
    const fol = new FoliageHost(), mpa = new MultiPassAlphaHost();
    const ctx = { effects } as never;
    fol.frame(ctx); mpa.frame(ctx);
    const fi = new FrameInputBuilder({ camera: cameraRecordOf(), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 }).build(true);
    fol.endFrame(); mpa.endFrame();
    expect([fi.smoothAlphaTest, fi.multiPassAlpha, fi.foliageA2c]).toEqual([true, true, true]);
    const o = drawFrame({ foliage: fi.foliageA2c, smooth: fi.smoothAlphaTest, mpa: fi.multiPassAlpha });
    expect(o.r.a.multiPassAlphaStats.lists).toBe(1);
    expect(o.passes.has(PASS_CLIP_A2C_SMOOTH)).toBe(false);
    expect(o.passes.has(PASS_CLIP_A2C)).toBe(false);
    expect(o.a2c).not.toContain('enable');
    const without = drawFrame({ foliage: true, smooth: true, mpa: false }); // control: the same frame without the override draws the smoothed pass
    expect(without.passes.has(PASS_CLIP_A2C_SMOOTH)).toBe(true);
  });

  it('the smoothed table is built once and reused frame to frame', () => {
    const r = worldRig({});
    r.fake.setOptions({ framebufferSamples: 4 });
    const s0 = r.w.addBlock(blockId(0, 0));
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP], { radius: 2 })]);
    const m = matrix(96, 2, 96);
    r.w.addPart(s0, chain, m, m[12], m[13], m[14]);
    const tables: unknown[] = [];
    for (let i = 0; i < 3; i++) {
      r.a.beginFrame({ ...frame([96, 30, -250]), smoothAlphaTest: true });
      r.a.drawOpaque({ ...TARGET, samples: 4 });
      tables.push((r.a as unknown as { execCtx: ExecContext }).execCtx.pipelines);
    }
    expect(tables[1]).toBe(tables[0]);
    expect(tables[2]).toBe(tables[0]);
    expect(r.a.foliage.smoothLists).toBe(3);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------------
// the golden-pin helper (the plain-program pins in the detail-fade, sway and vivid-grade tests hash the mesh and cell families through it)

describe('preSmoothAlpha: the helper those pins read the program text through', () => {
  const progs = programSources({ partsPerRow: 64, surfacesPerRow: 64, multiDraw: false }).filter((x) => x.name === 'mesh' || x.name === 'cell');

  it('the shipped mesh and cell fragments carry the pass 4 branch, the helper takes exactly that out, and the pass 3 and pass 1 lines stay', () => {
    expect(progs.map((x) => x.name).sort()).toEqual(['cell', 'mesh']);
    for (const p of progs) {
      expect(p.fragment, p.name).toMatch(/if \(u_pass == 4\) \{ float cov = a2cSmoothCoverage\(u_tex, v_uv, s0\.y, u_sunColor\.w, s0\.z\); if \(s0\.z > 0\.0\) \{ if \(cov == 0\.0\) discard;/);
      const pre = preSmoothAlpha(p.fragment);
      expect(pre, p.name).not.toMatch(/a2cSmooth|u_pass == 4|pass != 4/);
      expect(pre, p.name).toContain('if (u_pass == 3 && s0.z > 0.0)');
      expect(pre, p.name).toContain('if (u_pass == 1 && texel.a < s0.z) discard;');
      expect(pre, p.name).toContain('( pass != 1 && pass != 3 ) || d.a >= alphaRef');
    }
  });

  it('refuses a fragment that is not the smoothed text, and cannot hide another edit (a changed line outside the smooth edits still changes the result)', () => {
    const f = progs[0].fragment;
    const pre = preSmoothAlpha(f);
    expect(() => preSmoothAlpha(pre)).toThrow();
    const edited = f.replace('if (u_pass == 1 && texel.a < s0.z) discard;', 'if (u_pass == 1 && texel.a < s0.z + 0.001) discard;');
    expect(edited).not.toBe(f);
    expect(preSmoothAlpha(edited)).not.toBe(pre);
    const twice = f.replace('if (u_pass == 3 && s0.z > 0.0)', 'if (u_pass == 4) { discard; }\n  if (u_pass == 3 && s0.z > 0.0)');
    expect(() => preSmoothAlpha(twice)).toThrow();
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------------
// 4. the host

describe('the host carries smoothAlphaTest next to foliage', () => {
  const ctx = (foliage: boolean, smooth: boolean) => ({ effects: { foliage, smoothAlphaTest: smooth } as never });
  const builder = () => new FrameInputBuilder({ camera: cameraRecordOf(), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });

  it('FoliageHost writes smoothAlpha from the `smoothAlphaTest` effect independently of `foliage`, and clears both after the frame', () => {
    const record = createFoliageRecord();
    const h = new FoliageHost({ record });
    h.frame(ctx(false, true));
    expect([record.on, record.smoothAlpha, h.on, h.smoothAlpha]).toEqual([false, true, false, true]);
    h.frame(ctx(true, false));
    expect([record.on, record.smoothAlpha]).toEqual([true, false]);
    h.frame(ctx(true, true));
    h.endFrame();
    expect([record.on, record.smoothAlpha]).toEqual([false, false]);
  });

  it('the shared record: the host\'s default write reaches the frame input\'s default read as FrameInput.smoothAlphaTest, and the foliage field is untouched by it', () => {
    const host = new FoliageHost();
    const b = builder();
    expect(b.build(true).smoothAlphaTest).toBe(false);
    host.frame(ctx(false, true));
    const f = b.build(true);
    expect([f.smoothAlphaTest, f.foliageA2c]).toEqual([true, false]);
    host.endFrame();
    expect(b.build(true).smoothAlphaTest).toBe(false);
  });

  it('installFoliage\'s hook writes it and its debug info reports it', () => {
    const hooks: Array<{ id: string; before?: (c: never) => void; after?: () => void }> = [];
    const infos = new Map<string, () => unknown>();
    installFoliage({ pipeline: { addFrameHook: (h: never) => { hooks.push(h); return () => {}; } }, debugInfo: (n: string, f: () => unknown) => { infos.set(n, f); return () => {}; } } as never);
    const b = builder();
    hooks[0].before!(ctx(true, true) as never);
    expect(b.build(true).smoothAlphaTest).toBe(true);
    expect(infos.get('foliage')!()).toEqual({ on: true, smoothAlpha: true });
    hooks[0].after!();
    expect(b.build(true).smoothAlphaTest).toBe(false);
    expect(infos.get('foliage')!()).toEqual({ on: false, smoothAlpha: false });
  });
});
