/**
 * acgl2 Multiple Pass Alpha (Enhanced effect `multiPassAlpha`, retail's `Render.MultiPassAlpha` option): clip-map (alpha-tested) surfaces draw blended instead of cut out.
 *
 * The retail rule, from the decomp (ACE docs: packages/acgl2/README.md, the Multiple Pass Alpha row): with the option on, `D3DPolyRender::DrawMesh @ 0059d4a0` delays a clip subset with the
 * "blend, no alpha test" flag, and `SetSurface @ 0059c4d0` then draws it SRCALPHA / INVSRCALPHA with the alpha test off and the depth write off (depth test kept). The pins:
 *   1. the pipeline table (`makeMultiPassAlphaPipelines`): exactly the two clip pipelines change, to the state of the alpha list; the source table and every other entry are untouched;
 *   2. the Executor: what a clip record puts on the GL (blend factors, depth mask, `u_pass`) with the effect on and off, and the order of the list;
 *   3. the REAL frame path (`Acgl2.beginFrame` / `drawOpaque` on the fake GL): off = today's frame, on = the blended clip draw, on with foliage = the blend wins and no coverage mips;
 *   4. the host: the record, the frame input (the retail Options row OR the effect), the installer;
 *   5. the presets: Classic and Low off, Medium and High on;
 *   6. the ORDER (depth first, then blended: the reorder that fixed a far card showing over a near one) against the legacy order behind the `mpaDepthFirst` switch, on a one-pixel model of the
 *      recorded draws (the sim reads the pass, depth func, depth mask and colour mask in force at each drawElements, so it runs the real frame path's state, not a copy of it).
 * Every GL assertion is made on the state in force AT the clip record's drawElements, not on a call somewhere in the frame.
 */
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import { Executor, REC_INTS, type ExecContext, type ExecPipeline } from '../packages/acgl2/src/draw/Executor.js';
import { PIPELINE_COUNT, PIPE_CELL, PIPE_CELL_CLIP, PIPE_MESH_ALPHA, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, makeA2cPipelines, makeMultiPassAlphaDepthPipelines, makeMultiPassAlphaPipelines, makeStandardPipelines } from '../packages/acgl2/src/draw/Pipelines.js';
import { MULTI_PASS_ALPHA_DEPTH_CUT, createMultiPassAlphaRecord } from '../packages/world-geom/src/records/multiPassAlpha.js';
import { FRAME_FLOATS, FRAME_OFFSET, packFrame } from '../packages/acgl2/src/gl/Ubo.js';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { glslFunction, type GVal } from './_harness/glslEval.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { MPA_DEPTH_CUT_DEBUG_VALUE, MPA_DEPTH_FIRST_DEBUG_SWITCH, MultiPassAlphaHost, installMultiPassAlpha } from '../packages/renderer/src/dreamweave/acgl2/multiPassAlphaHost.ts';
import { GFX_FEATURES } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.js';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { PART_FADED } from '../packages/acgl2/src/index.js';
import { createFakeGl, type FakeCall } from './_harness/acgl2FakeGl.ts';
import { addChain, addMesh, blockId, frame, matrix, rig as worldRig } from './_harness/acgl2WorldRig.ts';

const prog = (_gl: WebGL2RenderingContext, name: string) => ({ name, handle: { name } as unknown as WebGLProgram, uDraw: { n: `${name}.u_draw` } as unknown as WebGLUniformLocation, uMultiPart: { n: `${name}.m` } as unknown as WebGLUniformLocation, uPass: { n: `${name}.u_pass`, name: 'u_pass' } as unknown as WebGLUniformLocation });

/** One drawElements of a recorded GL log with the pass, blend and depth mask in force at that call. */
interface DrawState { pass: number | null; blend: boolean | null; blendFn: number[] | null; depthMask: boolean | null; depthFunc: number | null; alphaToCoverage: boolean; colorWrite: boolean }
function drawStates(log: readonly FakeCall[], gl: WebGL2RenderingContext): DrawState[] {
  const A2C = 0x809e;
  let pass: number | null = null, blend: boolean | null = null, blendFn: number[] | null = null, depthMask: boolean | null = null, depthFunc: number | null = null, a2c = false, colorWrite = true;
  const out: DrawState[] = [];
  for (const c of log) {
    if (c.name === 'uniform1i' && (c.args[0] as { name?: string })?.name === 'u_pass') pass = c.args[1] as number;
    else if (c.name === 'enable' || c.name === 'disable') { if (c.args[0] === gl.BLEND) blend = c.name === 'enable'; else if (c.args[0] === A2C) a2c = c.name === 'enable'; }
    else if (c.name === 'blendFuncSeparate') blendFn = c.args.slice(0, 4) as number[];
    else if (c.name === 'blendFunc') blendFn = [c.args[0] as number, c.args[1] as number, c.args[0] as number, c.args[1] as number];
    else if (c.name === 'depthMask') depthMask = c.args[0] as boolean;
    else if (c.name === 'depthFunc') depthFunc = c.args[0] as number;
    else if (c.name === 'colorMask') colorWrite = c.args[0] === true || c.args[1] === true || c.args[2] === true || c.args[3] === true;
    else if (c.name === 'drawElements' || c.name === 'drawElementsInstanced') out.push({ pass, blend, blendFn: blendFn ? [...blendFn] : null, depthMask, depthFunc, alphaToCoverage: a2c, colorWrite });
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------
// 1. the pipeline table

describe('makeMultiPassAlphaPipelines: the clip pipelines draw like retail\'s delayed clip list with the option on', () => {
  const fake = createFakeGl();
  const gl = fake.gl;
  const std = makeStandardPipelines(gl, { get: (n: string) => prog(gl, n), programs: new Map() } as never);

  it('control: the standard clip pipeline is today\'s alpha test (u_pass 1), ONE / ONE_MINUS_SRC_ALPHA, depth write on', () => {
    expect(std[PIPE_MESH_CLIP].pass).toBe(1);
    expect(std[PIPE_MESH_CLIP].blend).toEqual({ src: gl.ONE, dst: gl.ONE_MINUS_SRC_ALPHA });
    expect(std[PIPE_MESH_CLIP].depthWrite).toBe(true);
    expect(std[PIPE_CELL_CLIP].depthWrite).toBe(true);
  });

  it('swaps exactly the mesh and cell clip pipelines; same program and gl_DrawID variant; every other entry is the same object; the source table is untouched', () => {
    const mpa = makeMultiPassAlphaPipelines(gl, std);
    expect(mpa.length).toBe(std.length);
    expect(mpa.length).toBe(PIPELINE_COUNT);
    for (let i = 0; i < std.length; i++) {
      if (i === PIPE_MESH_CLIP || i === PIPE_CELL_CLIP) {
        expect(mpa[i]).not.toBe(std[i]);
        expect(mpa[i].program).toBe(std[i].program);
        expect(mpa[i].programMulti).toBe(std[i].programMulti);
        expect(mpa[i].programFade).toBe(std[i].programFade);
      } else expect(mpa[i], `entry ${i}`).toBe(std[i]);
    }
    expect(std[PIPE_MESH_CLIP].pass).toBe(1); // the source is not mutated
    expect(std[PIPE_MESH_CLIP].depthWrite).toBe(true);
  });

  it('the swapped state is SetSurface\'s with the clip flag: SRC_ALPHA / ONE_MINUS_SRC_ALPHA colour, no alpha test (u_pass 2), depth write off, back faces culled; depth LEQUAL by default (depth first), retail\'s LESS in the legacy order', () => {
    const mpa = makeMultiPassAlphaPipelines(gl, std);
    const legacy = makeMultiPassAlphaPipelines(gl, std, false);
    for (const i of [PIPE_MESH_CLIP, PIPE_CELL_CLIP]) {
      expect(legacy[i].depthFunc, `legacy ${i}`).toBe(gl.LESS);
      expect(legacy[i].depthWrite).toBe(false);
      expect(legacy[i].pass).toBe(2);
      expect(mpa[i].depthFunc, `depth first ${i}`).toBe(gl.LEQUAL);
    }
    for (const i of [PIPE_MESH_CLIP, PIPE_CELL_CLIP]) {
      expect(mpa[i].blend, `entry ${i}`).toEqual({ src: gl.SRC_ALPHA, dst: gl.ONE_MINUS_SRC_ALPHA, srcA: gl.ONE, dstA: gl.ONE_MINUS_SRC_ALPHA });
      expect(mpa[i].pass).toBe(2);
      expect(mpa[i].depthTest).toBe(true);
      expect(mpa[i].depthWrite).toBe(false);
      expect(mpa[i].cullBack).toBe(true);
      expect(mpa[i].colorWrite).toBe(true);
      expect(mpa[i].alphaToCoverage).toBe(false); // explicit: a table that already carried the foliage A2C clip loses it
    }
  });

  it('a clip row now takes the alpha list\'s colour state (pass, blend factors, depth write and test), which is retail\'s: both go through SetSurface\'s blend-without-test branch', () => {
    const mpa = makeMultiPassAlphaPipelines(gl, std);
    const a = mpa[PIPE_MESH_ALPHA];
    for (const i of [PIPE_MESH_CLIP, PIPE_CELL_CLIP]) {
      expect(mpa[i].pass).toBe(a.pass);
      expect(mpa[i].depthWrite).toBe(a.depthWrite);
      expect(mpa[i].depthTest).toBe(a.depthTest);
      expect(mpa[i].depthFunc).toBe(gl.LEQUAL); // the one difference from the alpha list's state (LESS): the blended draw must pass against the depth its own card wrote first
      expect(a.depthFunc).toBe(gl.LESS);
      expect([mpa[i].blend!.src, mpa[i].blend!.dst]).toEqual([a.blend!.src, a.blend!.dst]);
    }
  });

  it('it also replaces the foliage effect\'s A2C clip pipelines when handed that table (a table of either kind in, the blended clip pipelines out)', () => {
    const a2c = makeA2cPipelines(gl, std);
    expect(a2c[PIPE_MESH_CLIP].alphaToCoverage).toBe(true);
    const mpa = makeMultiPassAlphaPipelines(gl, a2c);
    expect(mpa[PIPE_MESH_CLIP].alphaToCoverage).toBeFalsy();
    expect(mpa[PIPE_MESH_CLIP].pass).toBe(2);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------------
// 2. the executor

describe('makeMultiPassAlphaDepthPipelines: the clip rows\' depth-only twin', () => {
  const gl = createFakeGl().gl;
  const std = makeStandardPipelines(gl, { get: (n: string) => prog(gl, n), programs: new Map() } as never);
  const depth = makeMultiPassAlphaDepthPipelines(gl, std);

  it('exactly the mesh and cell clip pipelines change, to the alpha test (u_pass 1, same programs), colour off, depth write on, LEQUAL, no blend', () => {
    for (let i = 0; i < PIPELINE_COUNT; i++) {
      if (i !== PIPE_MESH_CLIP && i !== PIPE_CELL_CLIP) { expect(depth[i]).toBe(std[i]); continue; }
      expect(depth[i].program).toBe(std[i].program);
      expect(depth[i].programMulti).toBe(std[i].programMulti);
      expect(depth[i].pass).toBe(1);
      expect(depth[i].colorWrite).toBe(false);
      expect(depth[i].depthWrite).toBe(true);
      expect(depth[i].depthTest).toBe(true);
      expect(depth[i].depthFunc).toBe(gl.LEQUAL);
      expect(depth[i].blend).toBeNull();
      expect(depth[i].alphaToCoverage === true).toBe(false);
    }
    expect(std[PIPE_MESH_CLIP].colorWrite).toBe(true); // the source table is untouched
  });
});

describe('the executor: what a clip record puts on the GL', () => {
  const list = (rows: number[][]): Int32Array => { const o = new Int32Array(rows.length * REC_INTS); rows.forEach((r, i) => o.set(r, i * REC_INTS)); return o; };
  function run(useMpa: boolean) {
    const f = createFakeGl();
    const gl = f.gl;
    const std = makeStandardPipelines(gl, { get: (n: string) => prog(gl, n), programs: new Map() } as never);
    const table = useMpa ? makeMultiPassAlphaPipelines(gl, std) : std;
    const cache = new GlStateCache(gl);
    const exec = new Executor(cache, null, {});
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const ebo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, 1 << 16, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    const ctx: ExecContext = { vao, pipelines: table, bucketTexture: () => ({}) as WebGLTexture };
    f.log.length = 0;
    exec.execute(list([[PIPE_MESH_OPAQUE, 0, 0, 0, 0, 3], [PIPE_MESH_CLIP, 0, 1, 1, 0, 3], [PIPE_MESH_ALPHA, 0, 2, 2, 0, 3]]), 3, ctx);
    return { gl, states: drawStates(f.log, gl) };
  }

  it('off: the clip draw is u_pass 1 with ONE / ONE_MINUS_SRC_ALPHA and the depth mask on (control: the test below fails when only the table differs)', () => {
    const { gl, states } = run(false);
    expect(states.length).toBe(3);
    expect(states[1].pass).toBe(1);
    expect(states[1].blendFn).toEqual([gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA]);
    expect(states[1].depthMask).toBe(true);
  });

  it('on: the clip draw is u_pass 2 with SRC_ALPHA / ONE_MINUS_SRC_ALPHA (coverage in the alpha channel) and the depth mask OFF at the draw; the opaque draw before it kept its mask and pass', () => {
    const { gl, states } = run(true);
    expect(states.length).toBe(3);
    expect(states[0].pass).toBe(0);
    expect(states[0].depthMask).toBe(true);
    expect(states[0].blend).toBe(false);
    expect(states[1].pass).toBe(2);
    expect(states[1].blend).toBe(true);
    expect(states[1].blendFn).toEqual([gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA]);
    expect(states[1].depthMask).toBe(false);
    expect(states[1].depthFunc).toBe(gl.LEQUAL);
  });

});

// ------------------------------------------------------------------------------------------------------------------------------------------------
// 3. the real frame path

describe('the real frame path (Acgl2.beginFrame / drawOpaque / drawAlpha on the fake GL)', () => {
  const TARGET = { framebuffer: null, width: 64, height: 64 };

  /** One frame of a world with one part carrying an opaque, a clip and an alpha batch; returns the draw states in the order the GL saw them. */
  function drawFrame(input: Record<string, unknown>, target: { framebuffer: null; width: number; height: number; samples?: number } = TARGET) {
    const r = worldRig({});
    r.fake.setOptions({ framebufferSamples: 4 });
    const s0 = r.w.addBlock(blockId(0, 0));
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA], { radius: 2 })]);
    const m = matrix(96, 2, 96);
    r.w.addPart(s0, chain, m, m[12], m[13], m[14]);
    r.a.beginFrame({ ...frame([96, 30, -250]), ...input });
    const from = r.fake.log.length;
    r.a.drawOpaque(target);
    const mid = r.fake.log.length;
    r.a.drawAlpha(target);
    const log = r.fake.since(from);
    const ctx = (r.a as unknown as { execCtx: ExecContext }).execCtx;
    const opaqueStates = drawStates(r.fake.log.slice(from, mid), r.fake.gl), alphaStates = drawStates(r.fake.log.slice(mid), r.fake.gl);
    const opaqueLog = r.fake.log.slice(from, mid);
    return { r, log, opaqueLog, ctx, opaqueStates, alphaStates, states: drawStates(log, r.fake.gl), samplesQueries: log.filter((c) => c.name === 'getParameter' && c.args[0] === 0x80a9).length };
  }
  const clipRecords = (r: ReturnType<typeof worldRig>): number => { let n = 0; for (let k = 0; k < r.w.opaqueCount; k++) if (r.w.opaqueList[k * REC_INTS] === PIPE_MESH_CLIP) n++; return n; };

  it('the world has a clip record to draw (so the checks below look at something)', () => {
    expect(clipRecords(drawFrame({}).r)).toBeGreaterThan(0);
  });

  it('off (omitted or false): the standard table, the clip draw is pass 1 with the depth mask on, and the two off spellings issue the same GL calls', () => {
    const omitted = drawFrame({}), falsy = drawFrame({ multiPassAlpha: false });
    for (const o of [omitted, falsy]) {
      expect(o.ctx.pipelines).toBe(o.r.a.standardPipelines());
      expect(o.states.map((s) => s.pass)).toContain(1);
      expect(o.states.find((s) => s.pass === 1)!.depthMask).toBe(true);
      expect(o.r.a.multiPassAlphaStats.lists).toBe(0);
    }
    const shape = (o: typeof omitted): string[] => o.log.map((c) => `${c.name}:${JSON.stringify(c.args.map((x) => (typeof x === 'object' ? '[obj]' : x)))}`);
    expect(shape(falsy)).toEqual(shape(omitted));
  });

  it('on: the clip record draws as pass 2, blended SRC_ALPHA / ONE_MINUS_SRC_ALPHA, depth mask off, AFTER the opaque record; no draw is pass 1', () => {
    const o = drawFrame({ multiPassAlpha: true });
    const gl = o.r.fake.gl;
    expect(o.ctx.pipelines).not.toBe(o.r.a.standardPipelines());
    expect(o.states.filter((s) => s.colorWrite).map((s) => s.pass)).not.toContain(1); // no COLOUR draw is the alpha-tested pass; the depth-only redraw below is
    const opaque = o.states.findIndex((s) => s.pass === 0), clip = o.states.findIndex((s) => s.pass === 2 && s.depthMask === false && s.blendFn !== null && s.blendFn[0] === gl.SRC_ALPHA);
    expect(opaque).toBeGreaterThanOrEqual(0);
    expect(clip).toBeGreaterThan(opaque);
    expect(o.states[clip].blendFn).toEqual([gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA]);
    expect(o.states[clip].blend).toBe(true);
    expect(o.states[clip].depthFunc).toBe(gl.LEQUAL);
    expect(o.r.a.multiPassAlphaStats.lists).toBeGreaterThan(0);
    expect(o.r.a.options.multiPassAlpha).toBe(true);
  });

  it('legacy order (mpaDepthFirst off): after the blended clip draw (LESS) the clip record is drawn AGAIN depth only (alpha-tested pass 1, colour mask off, depth mask on, LEQUAL), inside drawOpaque, so the world depth buffer keeps the canopy before the alpha list', () => {
    const o = drawFrame({ multiPassAlpha: true, multiPassAlphaDepthFirst: false });
    const gl = o.r.fake.gl;
    const clips = clipRecords(o.r);
    const st = o.opaqueStates;
    const blended = st.map((s, i) => (s.pass === 2 && s.colorWrite && s.depthMask === false ? i : -1)).filter((i) => i >= 0);
    const depthOnly = st.map((s, i) => (!s.colorWrite ? i : -1)).filter((i) => i >= 0);
    expect(blended.length).toBe(clips); // control: one blended draw per clip record, so the count below means one redraw per record
    for (const i of blended) expect(st[i].depthFunc).toBe(gl.LESS); // retail's own test in the legacy order
    expect(depthOnly.length).toBe(clips);
    for (const i of depthOnly) {
      const d = st[i];
      expect(d.pass).toBe(1);
      expect(d.depthMask).toBe(true);
      expect(d.depthFunc).toBe(gl.LEQUAL);
      expect(d.blend).toBe(false);
      expect(d.alphaToCoverage).toBe(false);
    }
    expect(Math.min(...depthOnly)).toBeGreaterThan(Math.max(...blended)); // after the colour draw it repeats
    expect(st.length).toBe(1 + clips + clips); // the opaque record once, each clip record twice: nothing but the clip rows is in the redraw
    expect(o.alphaStates.every((s) => s.colorWrite)).toBe(true); // the alpha list draws after, in colour
    expect(o.r.a.multiPassAlphaStats.depthPasses).toBeGreaterThan(0);
    expect(o.ctx.pipelines).toBe((o.r.a as unknown as { mpaTable: { legacy: readonly ExecPipeline[] } }).mpaTable.legacy); // and so is the blended table (the legacy one: LESS)
    const masks = o.opaqueLog.filter((c) => c.name === 'colorMask');
    expect(masks.some((m) => m.args[0] === false)).toBe(true); // control: the depth pass did turn it off, so the line below looks at something
    expect(masks[masks.length - 1].args).toEqual([true, true, true, true]); // and drawOpaque ends with the colour mask on, for what draws next (the host's own passes)
  });

  it('ListFill notes the clip records as runs: every record inside a run is a clip pipeline, every clip record is inside one, the runs are ordered and do not touch', () => {
    const o = drawFrame({ multiPassAlpha: true });
    const w = o.r.w;
    expect(w.clipRangeCount).toBeGreaterThan(0);
    const inRun = new Uint8Array(w.opaqueCount);
    let prevEnd = -1;
    for (let i = 0; i < w.clipRangeCount; i++) {
      const a = w.clipRanges[2 * i], b = w.clipRanges[2 * i + 1];
      expect(b).toBeGreaterThan(a);
      expect(a).toBeGreaterThan(prevEnd); // sorted, and two adjacent runs would have been one
      prevEnd = b;
      for (let k = a; k < b; k++) inRun[k] = 1;
    }
    for (let k = 0; k < w.opaqueCount; k++) {
      const pl = w.opaqueList[k * REC_INTS];
      expect(inRun[k] === 1, `record ${k} (pipeline ${pl})`).toBe(pl === PIPE_MESH_CLIP || pl === PIPE_CELL_CLIP);
    }
  });

  it('a faded part\'s clip row draws with the alpha pipeline, so it is in no run and is not redrawn, and the touching clip records share one run', () => {
    const r = worldRig({});
    const s0 = r.w.addBlock(blockId(0, 0));
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP], { radius: 2 })]);
    const at = (x: number, fl = 0): void => { const m = matrix(x, 2, 96); r.w.addPart(s0, chain, m, m[12], m[13], m[14], fl); };
    at(96); at(98, PART_FADED); at(100); at(102); // clip, faded (alpha pipeline), clip, clip: two runs, the second two records long
    r.a.beginFrame({ ...frame([96, 30, -250]), multiPassAlpha: true });
    const from = r.fake.log.length;
    r.a.drawOpaque(TARGET);
    const st = drawStates(r.fake.since(from), r.fake.gl);
    const w = r.w;
    let clips = 0, other = 0;
    for (let k = 0; k < w.opaqueCount; k++) { const pl = w.opaqueList[k * REC_INTS]; if (pl === PIPE_MESH_CLIP) clips++; else if (pl !== PIPE_MESH_OPAQUE) other++; }
    expect(clips).toBe(3);
    expect(other).toBe(1); // control: the faded part's clip row IS in the list, on a non-clip pipeline
    const want: number[] = []; // the maximal stretches of clip records, scanned from the list itself
    for (let k = 0; k < w.opaqueCount; k++) {
      if (w.opaqueList[k * REC_INTS] !== PIPE_MESH_CLIP) continue;
      if (want.length > 0 && want[want.length - 1] === k) want[want.length - 1] = k + 1; else want.push(k, k + 1);
    }
    expect(want.length).toBe(2); // control: the three plain clip records touch, so they are ONE stretch of three; the faded row is not part of it
    expect(want[1] - want[0]).toBe(3);
    expect(Array.from(w.clipRanges.slice(0, 2 * w.clipRangeCount))).toEqual(want);
    expect(st.filter((x) => !x.colorWrite).length).toBe(clips); // one depth-only redraw per clip record
    // every colour draw of the opaque list leaves the alpha channel solid over solid ground (the god rays read it as coverage): no blend, or coverage factors; the faded row's own colour factors would not
    const alphaOf = (x: DrawState): number[] | null => (x.blend === true ? x.blendFn!.slice(2) : null);
    const faded = st.filter((x) => x.colorWrite && x.blend === true && x.depthFunc === r.fake.gl.LESS);
    expect(faded.length).toBe(1);
    for (const x of st.filter((q) => q.colorWrite)) expect(alphaOf(x) ?? [r.fake.gl.ONE, r.fake.gl.ONE_MINUS_SRC_ALPHA]).toEqual([r.fake.gl.ONE, r.fake.gl.ONE_MINUS_SRC_ALPHA]);
    expect(st.length).toBe(w.opaqueCount + clips); // and nothing else is drawn twice (the faded row is not redrawn in colour)
  });

  it('a clip run that straddles the indoor split is redrawn in both spans, each part clipped to its span (ranges [3, 9]; spans [0, 6) and [6, 9))', () => {
    const o = drawFrame({ multiPassAlpha: true });
    const acg = o.r.a as unknown as {
      multiPassAlphaDepth: (c: { depth: ExecPipeline[] }, w: { clipRanges: Int32Array; clipRangeCount: number }, list: Int32Array, from: number, count: number, ctx: ExecContext) => void;
      executor: { execute: (...a: unknown[]) => unknown };
    };
    const calls: number[][] = [];
    const real = acg.executor.execute;
    acg.executor.execute = (_list: unknown, count: unknown, _ctx: unknown, from: unknown): unknown => { calls.push([from as number, count as number]); return undefined; };
    try {
      const list = new Int32Array(64 * REC_INTS);
      const run = (ranges: number[], from: number, count: number): number[][] => {
        calls.length = 0;
        acg.multiPassAlphaDepth.call(o.r.a, { depth: [] }, { clipRanges: Int32Array.from(ranges), clipRangeCount: ranges.length / 2 }, list, from, count, o.ctx);
        return calls.map((c) => [...c]);
      };
      expect(run([3, 9], 0, 6)).toEqual([[3, 6]]); // the landscape span: the run's first part
      expect(run([3, 9], 6, 9)).toEqual([[6, 9]]); // the cell span: the rest of it
      expect(run([3, 9], 0, 9)).toEqual([[3, 9]]); // no split: the whole run, as before
      expect(run([3, 5, 7, 9], 6, 9)).toEqual([[7, 9]]); // a run wholly in the other span is still skipped (control: the clamp does not draw everything)
      expect(run([10, 12], 0, 9)).toEqual([]); // and one past the list
    } finally { acg.executor.execute = real; }
  });

  it('a throw inside the depth pass puts the blended table back and leaves the colour mask on (the pass cleans up in a finally)', () => {
    const o = drawFrame({ multiPassAlpha: true });
    const r = o.r;
    const acg = r.a as unknown as { mpaTable: { table: readonly ExecPipeline[]; depth: readonly ExecPipeline[] }; executor: { execute: (...a: unknown[]) => unknown } };
    const real = acg.executor.execute.bind(acg.executor);
    let threw = 0;
    acg.executor.execute = (...a: unknown[]): unknown => { const r0 = real(...a); if ((a[2] as ExecContext).pipelines === acg.mpaTable.depth) { threw++; throw new Error('boom'); } return r0; }; // the depth draws run (the colour mask goes off), THEN it throws
    r.a.beginFrame({ ...frame([96, 30, -250]), multiPassAlpha: true });
    const from = r.fake.log.length;
    expect(() => r.a.drawOpaque(TARGET)).toThrow('boom');
    expect(threw).toBe(1);
    const ctx = (r.a as unknown as { execCtx: ExecContext }).execCtx;
    expect(ctx.pipelines).toBe(acg.mpaTable.table);
    const masks = r.fake.since(from).filter((c) => c.name === 'colorMask');
    expect(masks.some((c) => c.args[0] === false)).toBe(true); // control: the colour mask WAS turned off by the depth draws before the throw
    expect(masks[masks.length - 1].args).toEqual([true, true, true, true]);
    // control: without the cleanup the pass would have left the depth table in place; the next frame draws normally
    acg.executor.execute = real;
    r.a.beginFrame({ ...frame([96, 30, -250]), multiPassAlpha: true });
    expect(() => r.a.drawOpaque(TARGET)).not.toThrow();
  });

  it('off: no draw of the frame is colour-masked (control: the depth redraw above exists only with the effect on)', () => {
    const o = drawFrame({});
    expect(o.states.every((s) => s.colorWrite)).toBe(true);
    expect(o.r.a.multiPassAlphaStats.depthPasses).toBe(0);
  });

  it('on with the foliage effect on, into a multisampled target: the blend wins (no alpha-to-coverage enable, no SAMPLES query, no pass 3) and the coverage alpha mips are off', () => {
    const o = drawFrame({ multiPassAlpha: true, foliageA2c: true }, { ...TARGET, samples: 4 });
    expect(o.states.map((s) => s.pass)).not.toContain(3);
    expect(o.states.every((s) => !s.alphaToCoverage)).toBe(true);
    expect(o.samplesQueries).toBe(0);
    expect(o.r.a.foliage.a2cLists).toBe(0);
    expect(o.r.a.textures!.coverageMips).toBe(false);
  });

  it('control: foliage alone into the same target still draws the A2C clip (pass 3, A2C on) with the coverage mips on, so the case above changed because of the blend and nothing else', () => {
    const o = drawFrame({ foliageA2c: true }, { ...TARGET, samples: 4 });
    expect(o.states.map((s) => s.pass)).toContain(3);
    expect(o.states.some((s) => s.alphaToCoverage)).toBe(true);
    expect(o.r.a.textures!.coverageMips).toBe(true);
  });

  it('on into ONE sample (no MSAA): the blend still draws (it needs no multisampled target)', () => {
    const r = worldRig({});
    r.fake.setOptions({ framebufferSamples: 0 });
    const s0 = r.w.addBlock(blockId(0, 0));
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP], { radius: 2 })]);
    const m = matrix(96, 2, 96);
    r.w.addPart(s0, chain, m, m[12], m[13], m[14]);
    r.a.beginFrame({ ...frame([96, 30, -250]), multiPassAlpha: true });
    const from = r.fake.log.length;
    r.a.drawOpaque(TARGET);
    const st = drawStates(r.fake.since(from), r.fake.gl);
    expect(st.some((s) => s.pass === 2 && s.depthMask === false)).toBe(true);
    expect(st.filter((s) => s.colorWrite).map((s) => s.pass)).not.toContain(1);
  });

  it('switching the effect off again goes back to today\'s frame, and the blended table is reused frame to frame and rebuilt with the standard table', () => {
    const r = worldRig({});
    r.w.addBlock(blockId(0, 0));
    const run = (mpa: boolean): readonly ExecPipeline[] => { r.a.beginFrame({ ...frame([96, 30, -250]), multiPassAlpha: mpa }); r.a.drawOpaque(TARGET); return (r.a as unknown as { execCtx: ExecContext }).execCtx.pipelines; };
    const a = run(true), b = run(true);
    expect(b).toBe(a);
    expect(run(false)).toBe(r.a.standardPipelines());
    expect(run(true)).toBe(a); // cached while the standard table is the same one
    (r.a as unknown as { rebuildTable(): void }).rebuildTable();
    const c = run(true);
    expect(c).not.toBe(a); // a rebuilt standard table gets a rebuilt blended one (it holds the program handles)
    expect(c[PIPE_MESH_CLIP].program).toBe(r.a.standardPipelines()![PIPE_MESH_CLIP].program);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------------
// 4. the host

describe('the host: the record, the frame input and the installer', () => {
  const ctx = (on: boolean) => ({ effects: { ...NO_EFFECTS, multiPassAlpha: on } });
  const src = (extra: Record<string, unknown> = {}) => ({ camera: cameraRecordOf(), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1, ...extra });

  it('MultiPassAlphaHost writes the record from the `multiPassAlpha` effect and clears it after the frame', () => {
    const record = createMultiPassAlphaRecord();
    const h = new MultiPassAlphaHost({ record });
    expect(h.on).toBe(false);
    h.frame(ctx(true));
    expect(record.on).toBe(true);
    expect(h.on).toBe(true);
    h.endFrame();
    expect(record.on).toBe(false);
    h.frame(ctx(false));
    expect(record.on).toBe(false);
  });

  it('the frame input joins the effect with the retail Options row: either one is FrameInput.multiPassAlpha, neither is false, and the row alone is read from the source each frame', () => {
    const record = createMultiPassAlphaRecord();
    let row = false;
    const b = new FrameInputBuilder(src({ multiPassAlphaEffect: record, multiPassAlpha: () => row }));
    expect(b.build(true).multiPassAlpha).toBe(false);
    record.on = true;
    expect(b.build(true).multiPassAlpha).toBe(true);
    record.on = false; row = true;
    expect(b.build(true).multiPassAlpha).toBe(true);
    record.on = true;
    expect(b.build(true).multiPassAlpha).toBe(true);
    record.on = false; row = false;
    expect(b.build(true).multiPassAlpha).toBe(false);
  });

  it('a source with no Options row: the effect alone decides, and with the effect off the field is false (the old default)', () => {
    const record = createMultiPassAlphaRecord();
    const b = new FrameInputBuilder(src({ multiPassAlphaEffect: record }));
    expect(b.build(true).multiPassAlpha).toBe(false);
    record.on = true;
    expect(b.build(true).multiPassAlpha).toBe(true);
  });

  it('the shared record: the host\'s default write reaches the frame input\'s default read, with no injection on either side', () => {
    const host = new MultiPassAlphaHost();
    const b = new FrameInputBuilder(src());
    expect(b.build(true).multiPassAlpha).toBe(false);
    host.frame(ctx(true));
    expect(b.build(true).multiPassAlpha).toBe(true);
    host.endFrame();
    expect(b.build(true).multiPassAlpha).toBe(false);
  });

  it('installMultiPassAlpha is a shipped feature (GFX_FEATURES) and registers a frame hook that writes the record', () => {
    expect(GFX_FEATURES).toContain(installMultiPassAlpha);
    const hooks: Array<{ id: string; before?: (c: never) => void; after?: () => void }> = [];
    const infos: string[] = [];
    const switches: string[] = [], values: string[] = [];
    installMultiPassAlpha({ pipeline: { addFrameHook: (h: never) => { hooks.push(h); return () => {}; } }, debugInfo: (n: string) => { infos.push(n); return () => {}; }, debugSwitch: (n: string) => { switches.push(n); return () => {}; }, debugValue: (n: string) => { values.push(n); return () => {}; } } as never);
    expect(hooks.map((h) => h.id)).toEqual(['multiPassAlpha']);
    expect(infos).toEqual(['multiPassAlpha']);
    expect(switches).toEqual(['mpaDepthFirst']); // the live A/B: __ac.gfxDebug.set('mpaDepthFirst', false)
    expect(values).toEqual(['mpaDepthCut']);
    const b = new FrameInputBuilder(src());
    hooks[0].before!(ctx(true) as never);
    expect(b.build(true).multiPassAlpha).toBe(true);
    hooks[0].after!();
    expect(b.build(true).multiPassAlpha).toBe(false);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------------
// 5. the presets

describe('the presets', () => {
  it('multiPassAlpha is off in Classic and Low (retail\'s default and its three lower presets) and on in Medium and High', () => {
    expect(NO_EFFECTS.multiPassAlpha).toBe(false);
    for (const p of ['classic', 'low'] as const) expect(presetEffects(p).multiPassAlpha, p).toBe(false);
    for (const p of ['medium', 'high'] as const) expect(presetEffects(p).multiPassAlpha, p).toBe(true);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------------
// 6. the order: depth first, then blended (the reorder), against the legacy order

/**
 * A one-pixel model of the frame's recorded draws. Each `drawElements` of the fake GL's log is replayed with the pass, depth func, depth mask and colour mask in force AT that draw, for the card
 * whose part the preceding `uniform2i(u_draw)` named: pass 1 = alpha test (a card below the 0.5 reference is discarded) writing depth where the colour mask is off, pass 2 = SRC_ALPHA /
 * ONE_MINUS_SRC_ALPHA over the colour buffer with the depth test but no depth write. The background is colour 0.5 at depth 1e9 (the far plane). It reads the state the real executor put on the GL, so a
 * change to the order, to a depth func or to a depth mask changes its answer; it never reads the pipeline tables or Acgl2's own fields.
 */
interface Card { colour: number; alpha: number; depth: number }
function onePixel(log: readonly FakeCall[], gl: WebGL2RenderingContext, cards: ReadonlyMap<number, Card>, cut = 0): { colour: number; depth: number; blendedBy: number[] } {
  let colour = 0.5, depth = 1e9;
  let pass = 0, depthFunc: number = gl.LESS, depthMask = true, colourOn = true, part = -1;
  const blendedBy: number[] = [];
  for (const c of log) {
    if (c.name === 'uniform1i' && (c.args[0] as { name?: string })?.name === 'u_pass') pass = c.args[1] as number;
    else if (c.name === 'uniform2i' && (c.args[0] as { name?: string })?.name === 'u_draw') part = c.args[1] as number;
    else if (c.name === 'depthFunc') depthFunc = c.args[0] as number;
    else if (c.name === 'depthMask') depthMask = c.args[0] as boolean;
    else if (c.name === 'colorMask') colourOn = c.args[0] === true;
    else if (c.name === 'drawElements' || c.name === 'drawElementsInstanced') {
      const card = cards.get(part);
      if (!card || pass === 0) continue; // the opaque rows: no card of this model
      if (pass === 1 && (card.alpha < 0.5 || card.alpha < cut)) continue; // the alpha test (the surface reference 0.5, and the depth cut when it is above that)
      const passes = depthFunc === gl.LEQUAL ? card.depth <= depth : depthFunc === gl.LESS ? card.depth < depth : false;
      if (!passes) continue;
      if (depthMask) depth = card.depth;
      if (colourOn) { colour = pass === 2 ? card.colour * card.alpha + colour * (1 - card.alpha) : card.colour; blendedBy.push(part); }
    }
  }
  return { colour, depth, blendedBy };
}

describe('the draw order: depth first (default) shows the nearest card; the legacy order lets a farther card drawn later show over a nearer one', () => {
  const TARGET = { framebuffer: null, width: 64, height: 64 };
  const CAM: [number, number, number] = [96, 30, -250];
  /**
   * The list is sorted by each part's SORT CENTRE (CYpt, far to near: `ListFill`, retail's order), not by the depth of the card at a pixel. So a big part whose centre is far (z 140) but whose branch
   * reaches toward the camera (its card is at depth 340 at this pixel) is drawn BEFORE a small part whose centre is nearer (z 100) but whose card is farther at the pixel (depth 350): the nearer
   * card first, the farther later, which is the order that fails. `near` is the branch card, `far` the small part's.
   */
  const BIG_Z = 140, SMALL_Z = 100;
  function twoCards(input: Record<string, unknown>) {
    const r = worldRig({});
    const s0 = r.w.addBlock(blockId(0, 0));
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_CLIP], { radius: 2 })]);
    const add = (z: number): number => { const m = matrix(96, 2, z); return r.w.addPart(s0, chain, m, m[12], m[13], m[14]); };
    const near = add(BIG_Z), far = add(SMALL_Z);
    r.a.beginFrame({ ...frame(CAM), ...input });
    const from = r.fake.log.length;
    r.a.drawOpaque(TARGET);
    const log = r.fake.since(from);
    const cards = new Map<number, Card>([[near, { colour: 1, alpha: 1, depth: 340 }], [far, { colour: 0, alpha: 1, depth: 350 }]]);
    return { r, log, near, far, cards };
  }
  /** The part order the real list drew the clip rows in (the colour-on draws of the first pass), read from the GL log. */
  const drawOrder = (log: readonly FakeCall[]): number[] => log.filter((c) => c.name === 'uniform2i' && (c.args[0] as { name?: string })?.name === 'u_draw').map((c) => c.args[1] as number);

  it('control: the card that is FARTHER at the pixel is later in the real list than the nearer one (the setup is the failure case, not a lucky order: the list sorts by part centre, not by pixel depth)', () => {
    const t = twoCards({ multiPassAlpha: true });
    const order = drawOrder(t.log);
    expect(order.indexOf(t.near)).toBeGreaterThanOrEqual(0);
    expect(order.indexOf(t.far)).toBeGreaterThan(order.indexOf(t.near));
  });

  it('REPRODUCTION (legacy order, mpaDepthFirst off): the far card, drawn later, passes the depth test against an opaque-only depth buffer and blends OVER the near card (the owner\'s pine screenshots)', () => {
    const t = twoCards({ multiPassAlpha: true, multiPassAlphaDepthFirst: false });
    const px = onePixel(t.log, t.r.fake.gl, t.cards);
    expect(px.colour).toBe(0); // the far card's colour (0) covers the near card's (1): the trees behind show through the nearest branch
    expect(px.blendedBy).toContain(t.far);
  });

  it('FIXED (depth first, the default and also spelled true): the same pixel shows the near card, the far card is rejected by the depth the first pass wrote, and the depth buffer holds the near card', () => {
    for (const input of [{ multiPassAlpha: true }, { multiPassAlpha: true, multiPassAlphaDepthFirst: true }]) {
      const t = twoCards(input);
      const px = onePixel(t.log, t.r.fake.gl, t.cards);
      expect(px.colour, JSON.stringify(input)).toBe(1);
      expect(px.blendedBy).toEqual([t.near]);
      expect(px.depth).toBe(t.cards.get(t.near)!.depth);
    }
  });

  it('a texel below the alpha-test reference writes no depth (the depth pass still cuts it out): the card behind it survives and is the one shown', () => {
    const t = twoCards({ multiPassAlpha: true });
    t.cards.get(t.near)!.alpha = 0.25;
    const px = onePixel(t.log, t.r.fake.gl, t.cards);
    expect(px.depth).toBe(t.cards.get(t.far)!.depth);
    expect(px.colour).toBe(0); // the far card's colour covers the near card's faint 25% blend (the hole of the cut-out)
  });

  it('the depth cut: a texel with alpha between the surface reference and the cut writes no depth, so the card behind survives the depth pass (no cut: it does not)', () => {
    const t = twoCards({ multiPassAlpha: true });
    t.cards.get(t.near)!.alpha = 0.7; // survives the reference (0.5)
    const noCut = onePixel(t.log, t.r.fake.gl, t.cards, 0);
    const cut = onePixel(t.log, t.r.fake.gl, t.cards, 0.8);
    expect(noCut.depth).toBe(t.cards.get(t.near)!.depth);
    expect(cut.depth).toBe(t.cards.get(t.far)!.depth);
  });

  it('the default cut: a near leaf\'s soft edge over a far leaf shows no sky, in either draw order; with no cut it blends with the sky (the pale rim, owner report 2026-12-31)', () => {
    const SKY = 0.5, NEAR = 1, FAR = 0; // onePixel's background is the sky
    const t = twoCards({ multiPassAlpha: true });
    const far = t.cards.get(t.far)!, near = t.cards.get(t.near)!;
    near.alpha = 0.7; // an edge texel: kept by the alpha test, not solid
    expect(onePixel(t.log, t.r.fake.gl, t.cards, 0).colour).toBeCloseTo(NEAR * 0.7 + SKY * 0.3, 9); // no cut: 30% sky, though a solid leaf is right behind
    const cut = createMultiPassAlphaRecord().depthCut;
    expect(onePixel(t.log, t.r.fake.gl, t.cards, cut).colour).toBe(FAR); // the near card is drawn first here, so the solid far leaf covers the soft texel
    // The other order: swap the two cards' places at the pixel, so the soft near texel is the one drawn last.
    t.cards.set(t.near, { ...far }); t.cards.set(t.far, { ...near });
    expect(onePixel(t.log, t.r.fake.gl, t.cards, cut).colour).toBeCloseTo(NEAR * 0.7 + FAR * 0.3, 9);
    // A solid near texel still hides the far leaf: the bug the depth-first order fixed stays fixed.
    t.cards.set(t.near, { ...near, alpha: 0.95 }); t.cards.set(t.far, { ...far });
    expect(onePixel(t.log, t.r.fake.gl, t.cards, cut).blendedBy).toEqual([t.near]);
  });

  it('the legacy order and the default draw the same SET of draws (the clip rows once blended, once depth only); only the order differs', () => {
    const a = drawStates(twoCards({ multiPassAlpha: true }).log, createFakeGl().gl);
    const b = drawStates(twoCards({ multiPassAlpha: true, multiPassAlphaDepthFirst: false }).log, createFakeGl().gl);
    expect(a.length).toBe(b.length);
    expect(a.filter((x) => !x.colorWrite).length).toBe(b.filter((x) => !x.colorWrite).length);
  });

  it('depth first, the frame path: every clip row is drawn depth only (pass 1, colour off, depth mask on, LEQUAL) BEFORE any is blended (pass 2, colour on, depth mask off, LEQUAL), inside drawOpaque', () => {
    const t = twoCards({ multiPassAlpha: true });
    const gl = t.r.fake.gl;
    const st = drawStates(t.log, gl);
    const depthOnly = st.map((x, i) => (!x.colorWrite ? i : -1)).filter((i) => i >= 0);
    const blended = st.map((x, i) => (x.pass === 2 && x.colorWrite && x.depthMask === false ? i : -1)).filter((i) => i >= 0);
    expect(depthOnly.length).toBe(2);
    expect(blended.length).toBe(2);
    expect(Math.max(...depthOnly)).toBeLessThan(Math.min(...blended));
    for (const i of depthOnly) { expect(st[i].pass).toBe(1); expect(st[i].depthMask).toBe(true); expect(st[i].depthFunc).toBe(gl.LEQUAL); expect(st[i].blend).toBe(false); }
    for (const i of blended) { expect(st[i].depthFunc).toBe(gl.LEQUAL); expect(st[i].blend).toBe(true); }
    expect(t.r.a.multiPassAlphaStats.depthPasses).toBeGreaterThan(0);
    expect(t.r.a.options.multiPassAlphaDepthFirst).toBe(true);
    const masks = t.log.filter((c) => c.name === 'colorMask');
    expect(masks[masks.length - 1].args).toEqual([true, true, true, true]); // and the colour mask is back on after it
  });

  it('the blended table follows the switch frame to frame (depth first: LEQUAL; legacy: LESS), both built once and reused', () => {
    const r = worldRig({});
    r.w.addBlock(blockId(0, 0));
    const run = (depthFirst: boolean): readonly ExecPipeline[] => { r.a.beginFrame({ ...frame(CAM), multiPassAlpha: true, multiPassAlphaDepthFirst: depthFirst }); r.a.drawOpaque(TARGET); return (r.a as unknown as { execCtx: ExecContext }).execCtx.pipelines; };
    const a = run(true), b = run(false);
    expect(a).not.toBe(b);
    expect(a[PIPE_MESH_CLIP].depthFunc).toBe(r.fake.gl.LEQUAL);
    expect(b[PIPE_MESH_CLIP].depthFunc).toBe(r.fake.gl.LESS);
    expect(run(true)).toBe(a);
    expect(run(false)).toBe(b);
    expect(r.a.options.multiPassAlphaDepthFirst).toBe(false);
  });

  it('depthPasses counts a span only when a clip run was drawn: a frame with opaque rows and no clip row counts none (control: the same world with a clip row counts one)', () => {
    const run = (pipelines: number[]): number => {
      const r = worldRig({});
      const s0 = r.w.addBlock(blockId(0, 0));
      const chain = addChain(r, [addMesh(r, pipelines, { radius: 2 })]);
      const m = matrix(96, 2, 96);
      r.w.addPart(s0, chain, m, m[12], m[13], m[14]);
      r.a.beginFrame({ ...frame(CAM), multiPassAlpha: true });
      r.a.drawOpaque(TARGET);
      return r.a.multiPassAlphaStats.depthPasses;
    };
    expect(run([PIPE_MESH_OPAQUE, PIPE_MESH_CLIP])).toBe(1);
    expect(run([PIPE_MESH_OPAQUE])).toBe(0);
  });

  it('multiPassAlphaSpan: the whole span through the depth-only table first, then ONLY the clip runs, each clipped to the span (ranges [3, 9]; spans [0, 6) and [6, 9)), the blended table put back', () => {
    const t = twoCards({ multiPassAlpha: true });
    const acg = t.r.a as unknown as {
      multiPassAlphaSpan: (c: { depth: ExecPipeline[] }, w: { clipRanges: Int32Array; clipRangeCount: number }, list: Int32Array, from: number, count: number, ctx: ExecContext) => void;
      executor: { execute: (...a: unknown[]) => unknown };
      execCtx: ExecContext;
    };
    const depthTable: ExecPipeline[] = [];
    const calls: Array<[number, number, boolean]> = [];
    const real = acg.executor.execute;
    acg.executor.execute = (_l: unknown, count: unknown, ctx: unknown, from: unknown): unknown => { calls.push([from as number, count as number, (ctx as ExecContext).pipelines === depthTable]); return undefined; };
    try {
      const list = new Int32Array(64 * REC_INTS);
      const blended = acg.execCtx.pipelines;
      const run = (ranges: number[], from: number, count: number): Array<[number, number, boolean]> => {
        calls.length = 0;
        acg.multiPassAlphaSpan.call(t.r.a, { depth: depthTable }, { clipRanges: Int32Array.from(ranges), clipRangeCount: ranges.length / 2 }, list, from, count, acg.execCtx);
        expect(acg.execCtx.pipelines).toBe(blended);
        return calls.map((c) => [...c] as [number, number, boolean]);
      };
      expect(run([3, 9], 0, 6)).toEqual([[0, 6, true], [3, 6, false]]);
      expect(run([3, 9], 6, 9)).toEqual([[6, 9, true], [6, 9, false]]);
      expect(run([3, 5, 7, 9], 6, 9)).toEqual([[6, 9, true], [7, 9, false]]);
      expect(run([10, 12], 0, 9)).toEqual([[0, 9, true]]); // a run past the list: only the depth-first pass
    } finally { acg.executor.execute = real; }
  });
});

// ------------------------------------------------------------------------------------------------------------------------------------------------
// 7. the switch and the cut reach acgl2

describe('mpaDepthFirst and mpaDepthCut: the host record, the frame input, acgl2 and the Frame block', () => {
  const TARGET = { framebuffer: null, width: 64, height: 64 };
  const src = (extra: Record<string, unknown> = {}) => ({ camera: cameraRecordOf(), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1, ...extra });

  it('the record defaults to depth first with the 0.9 cut; the host setters write it (the cut is clamped to 0..1 and a non-finite value is 0)', () => {
    const record = createMultiPassAlphaRecord();
    expect(record.depthFirst).toBe(true);
    expect(record.depthCut).toBe(MULTI_PASS_ALPHA_DEPTH_CUT);
    const h = new MultiPassAlphaHost({ record });
    h.setDepthFirst(false);
    h.setDepthCut(0.6);
    expect([record.depthFirst, record.depthCut, h.depthFirst, h.depthCut]).toEqual([false, 0.6, false, 0.6]);
    h.setDepthCut(7); expect(record.depthCut).toBe(1);
    h.setDepthCut(-2); expect(record.depthCut).toBe(0);
    h.setDepthCut(Number.NaN); expect(record.depthCut).toBe(0);
    h.frame({ effects: { ...NO_EFFECTS, multiPassAlpha: true } }); h.endFrame();
    expect(record.depthFirst).toBe(false); // the per-frame hook leaves both alone
    expect(MPA_DEPTH_FIRST_DEBUG_SWITCH).toBe('mpaDepthFirst');
    expect(MPA_DEPTH_CUT_DEBUG_VALUE).toBe('mpaDepthCut');
  });

  it('the installed debug switch and value write the record the frame input reads (the real runtime registry: __ac.gfxDebug.set)', () => {
    const switches = new Map<string, (on: boolean) => void>(), values = new Map<string, (v: number) => void>();
    installMultiPassAlpha({ pipeline: { addFrameHook: () => () => {} }, debugInfo: () => () => {}, debugSwitch: (n: string, f: (on: boolean) => void) => { switches.set(n, f); return () => {}; }, debugValue: (n: string, f: (v: number) => void) => { values.set(n, f); return () => {}; } } as never);
    const b = new FrameInputBuilder(src());
    try {
      expect(b.build(true).multiPassAlphaDepthFirst).toBe(true);
      expect(b.build(true).multiPassAlphaDepthCut).toBe(MULTI_PASS_ALPHA_DEPTH_CUT);
      switches.get('mpaDepthFirst')!(false);
      values.get('mpaDepthCut')!(0.4);
      expect(b.build(true).multiPassAlphaDepthFirst).toBe(false);
      expect(b.build(true).multiPassAlphaDepthCut).toBe(0.4);
    } finally { switches.get('mpaDepthFirst')!(true); values.get('mpaDepthCut')!(MULTI_PASS_ALPHA_DEPTH_CUT); }
    expect(b.build(true).multiPassAlphaDepthFirst).toBe(true);
  });

  it('the frame input carries the record\'s order and cut each frame', () => {
    const record = createMultiPassAlphaRecord();
    const b = new FrameInputBuilder(src({ multiPassAlphaEffect: record }));
    expect([b.build(true).multiPassAlphaDepthFirst, b.build(true).multiPassAlphaDepthCut]).toEqual([true, MULTI_PASS_ALPHA_DEPTH_CUT]);
    record.depthFirst = false; record.depthCut = 0.5;
    expect([b.build(true).multiPassAlphaDepthFirst, b.build(true).multiPassAlphaDepthCut]).toEqual([false, 0.5]);
  });

  it('the Frame block: look.w carries the cut while Multiple Pass Alpha draws depth first, and is 0 with the effect off, the legacy order, or no cut; the packer clamps it', () => {
    const r = worldRig({});
    r.w.addBlock(blockId(0, 0));
    const cutOf = (input: Record<string, unknown>): number => {
      r.a.beginFrame({ ...frame([96, 30, -250]), ...input });
      const out = new Float32Array(FRAME_FLOATS);
      packFrame(out, r.w.frameUboInput);
      return out[FRAME_OFFSET.mpaDepthCut];
    };
    expect(FRAME_OFFSET.mpaDepthCut).toBe(43); // look.w, the lane the layout doc names free
    expect(cutOf({ multiPassAlpha: true, multiPassAlphaDepthCut: 0.6 })).toBeCloseTo(0.6, 6);
    expect(cutOf({ multiPassAlpha: true })).toBe(0);
    expect(cutOf({ multiPassAlpha: false, multiPassAlphaDepthCut: 0.6 })).toBe(0);
    expect(cutOf({ multiPassAlpha: true, multiPassAlphaDepthFirst: false, multiPassAlphaDepthCut: 0.6 })).toBe(0);
    expect(cutOf({ multiPassAlpha: true, multiPassAlphaDepthCut: 3 })).toBe(1);
    expect(cutOf({ multiPassAlpha: true, multiPassAlphaDepthCut: -1 })).toBe(0);
  });

  it('the clip-test lines cut from the SHIPPED mesh and cell fragments, evaluated: u_pass 1 discards exactly when texel.a < max(s0.z, cut); u_pass 0, 2 and 3 never discard', () => {
    const progs = [...programSources({ partsPerRow: 256, surfacesPerRow: 512 }), ...programSources({ partsPerRow: 256, surfacesPerRow: 512, multiDraw: true })].filter((x) => x.name.startsWith('mesh') || x.name.startsWith('cell'));
    expect(new Set(progs.map((x) => x.name))).toEqual(new Set(['mesh', 'meshMulti', 'cell', 'cellMulti']));
    let discards = 0, keeps = 0;
    for (const x of progs) {
      const lines = x.fragment.match(/^[ \t]*if \(u_pass == 1 && texel\.a < [^;\n]*\) discard;/gm) ?? [];
      expect(lines.length, `${x.name}: the surface reference test and the cut test`).toBe(2);
      const names: Record<string, GVal> = { u_pass: 1, texel: [0, 0, 0, 0], s0: [0, 0, 0, 0], u_look: [0, 0, 0, 0] };
      const clipDiscards = glslFunction(`float clipDiscards() {\n${lines.map((l) => l.replace('discard;', 'return 1.0;')).join('\n')}\n  return 0.0;\n}`, { names });
      for (const pass of [0, 1, 2, 3]) for (const cut of [0, 0.6]) for (const a of [0.7, 0.5, 0.3]) for (const z of [0.7, 0.3]) {
        names.u_pass = pass; names.texel = [0, 0, 0, a]; names.s0 = [0, 0, z, 0]; names.u_look = [0, 0, 0, cut];
        const want = pass === 1 && a < Math.max(z, cut) ? 1 : 0;
        expect(clipDiscards(), `${x.name}: pass ${pass} cut ${cut} texel.a ${a} s0.z ${z}`).toBe(want);
        if (want) discards++; else keeps++;
      }
    }
    expect(discards).toBeGreaterThan(0); // controls: the grid has both outcomes, and a case only the cut discards (a 0.5, z 0.3, cut 0.6)
    expect(keeps).toBeGreaterThan(0);
    for (const x of programSources({ partsPerRow: 256, surfacesPerRow: 512 }).filter((q) => q.name === 'particle' || q.name === 'land')) expect(x.fragment, x.name).not.toContain('u_look.w'); // no other program reads the lane
  });

  it('the Executor records nothing new per frame for the cut: a frame with a cut and one without issue the same GL calls (the cut is data in the Frame block)', () => {
    const shape = (cut: number): string[] => {
      const r = worldRig({});
      const s0 = r.w.addBlock(blockId(0, 0));
      const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP], { radius: 2 })]);
      const m = matrix(96, 2, 96);
      r.w.addPart(s0, chain, m, m[12], m[13], m[14]);
      r.a.beginFrame({ ...frame([96, 30, -250]), multiPassAlpha: true, multiPassAlphaDepthCut: cut });
      const from = r.fake.log.length;
      r.a.drawOpaque(TARGET);
      return r.fake.since(from).filter((c) => c.name !== 'bufferSubData').map((c) => c.name);
    };
    expect(shape(0.6)).toEqual(shape(0));
  });
});
