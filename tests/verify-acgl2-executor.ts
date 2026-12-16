/**
 * @ac/acgl2 Executor: exact GL call counts for synthetic draw lists, the calls/draw budget on a realistic list, and the opt-in
 * coalesce and multidraw paths (including the fallback without WEBGL_multi_draw).
 */
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import type { LinkedProgram } from '../packages/acgl2/src/gl/ProgramSet.js';
import { Executor, REC_INTS, type ExecContext, type ExecPipeline, type PartClip } from '../packages/acgl2/src/draw/Executor.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

function prog(name: string, hasPass = true): LinkedProgram {
  return { name, handle: { name } as unknown as WebGLProgram, uDraw: { n: `${name}.u_draw` } as unknown as WebGLUniformLocation,
    uMultiPart: { n: `${name}.u_multiPart` } as unknown as WebGLUniformLocation, uPass: hasPass ? { n: `${name}.u_pass` } as unknown as WebGLUniformLocation : null };
}

interface Rig {
  fake: ReturnType<typeof createFakeGl>;
  cache: GlStateCache;
  exec: Executor;
  ctx: ExecContext;
  pipelines: ExecPipeline[];
}

function rig(opts: { multiExt?: boolean; coalesce?: boolean; multidraw?: boolean } = {}): Rig {
  const fake = createFakeGl({ extensions: opts.multiExt ? ['WEBGL_multi_draw'] : [] });
  const cache = new GlStateCache(fake.gl);
  const mesh = prog('mesh');
  const meshMulti = prog('meshMulti');
  const punch = prog('punch');
  const base = { depthTest: true, depthWrite: true, depthFunc: fake.gl.LESS, cullBack: true, colorWrite: true, blend: null } as const;
  const gl = fake.gl;
  const pipelines: ExecPipeline[] = [
    { ...base, program: mesh, programMulti: meshMulti, pass: 0 },
    { ...base, program: mesh, programMulti: meshMulti, pass: 1, blend: { src: gl.ONE, dst: gl.ONE_MINUS_SRC_ALPHA } },
    { ...base, program: mesh, programMulti: meshMulti, pass: 2, depthWrite: false, blend: { src: gl.SRC_ALPHA, dst: gl.ONE_MINUS_SRC_ALPHA } },
    // The punch pipeline as makeStandardPipelines builds it: retail's DEPTHTEST_ALWAYS (DrawPortalPolyInternal @ 0059bc90), colour off, depth write on.
    { ...base, program: punch, pass: 0, colorWrite: false, depthFunc: gl.ALWAYS },
    { ...base, program: prog('land', false), pass: 0 },
    { ...base, program: mesh, programMulti: meshMulti, pass: 0, depthFunc: gl.LEQUAL },
  ];
  // A real VAO with an element buffer, as the arena provides: the fake checks every draw against it (bound buffer, alignment, range).
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const ebo = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, 1 << 20, gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  const buckets = Array.from({ length: 16 }, (_, i) => ({ bucket: i }) as unknown as WebGLTexture);
  const exec = new Executor(cache, opts.multiExt ? (gl.getExtension('WEBGL_multi_draw') as never) : null, { coalesce: opts.coalesce ?? false, multidraw: opts.multidraw ?? false });
  const ctx: ExecContext = { vao, pipelines, bucketTexture: (b) => buckets[b] };
  fake.log.length = 0;
  return { fake, cache, exec, ctx, pipelines };
}

/** records: [pipeline, bucket, part, surface, first, count] rows. */
function list(rows: number[][]): Int32Array {
  const out = new Int32Array(rows.length * REC_INTS);
  rows.forEach((r, i) => out.set(r, i * REC_INTS));
  return out;
}

describe('acgl2 Executor: exact call counts', () => {
  it('a fresh cache pays the full state setup once, then 2 calls per draw', () => {
    const r = rig();
    // 5 draws, one pipeline, one bucket: parts all different so every draw needs its own uniform2i.
    const l = list([[0, 0, 1, 0, 0, 30], [0, 0, 2, 0, 0, 30], [0, 0, 3, 1, 30, 60], [0, 0, 4, 1, 30, 60], [0, 0, 5, 1, 90, 12]]);
    const sum = r.exec.execute(l, 5, r.ctx);
    // setup, counted by hand: bindVertexArray 1; apply(opaque): useProgram, blend off, depthTest, depthFunc, depthMask, frontFace,
    // alpha-to-coverage off, stencil off, cull on, cullFace, colorMask, polygonOffset off, u_pass = 13; bucket: activeTexture +
    // bindTexture = 2. Draws: 5 x (uniform2i + drawElements).
    expect(r.fake.log.length).toBe(1 + 13 + 2 + 5 * 2);
    expect(r.cache.stats.glCalls).toBe(r.fake.log.length);
    expect(sum.drawCalls).toBe(5);
    expect(r.fake.count('drawElements')).toBe(5);
    expect(r.fake.count('uniform2i')).toBe(5);
  });

  it('a state change between draws costs exactly the changed setters', () => {
    const r = rig();
    // opaque x2, alpha x2, opaque x1, in bucket 0 then bucket 1 for the last one.
    const l = list([[0, 0, 1, 0, 0, 3], [0, 0, 2, 0, 0, 3], [2, 0, 3, 0, 0, 3], [2, 0, 4, 0, 0, 3], [0, 1, 5, 0, 0, 3]]);
    r.exec.execute(l, 5, r.ctx);
    const setup = 1 + 13 + 2;
    // opaque -> alpha (same program): blend on, blendFuncSeparate, blendEquationSeparate, depthMask(false), u_pass(2) = 5
    // alpha -> opaque: blend off, depthMask(true), u_pass(0) = 3 ; bucket 0 -> 1: bindTexture only (unit 2 already active) = 1
    expect(r.fake.log.length).toBe(setup + 5 * 2 + 5 + 3 + 1);
    expect(r.cache.stats.glCalls).toBe(r.fake.log.length);
    expect(r.cache.stats.programSwitches).toBe(1);
    expect(r.cache.stats.textureBinds).toBe(2);
  });

  it('a repeated (part, surface) on the same program skips the uniform', () => {
    const r = rig();
    r.exec.execute(list([[0, 0, 7, 3, 0, 3], [0, 0, 7, 3, 3, 3], [0, 0, 7, 3, 6, 3]]), 3, r.ctx);
    expect(r.fake.count('uniform2i')).toBe(1);
    expect(r.fake.count('drawElements')).toBe(3);
  });

  it('draw byte offsets and counts are index units times four', () => {
    const r = rig();
    r.exec.execute(list([[0, 0, 1, 0, 25, 9]]), 1, r.ctx);
    const d = r.fake.log.find((c) => c.name === 'drawElements')!;
    expect(d.args.slice(1)).toEqual([9, r.fake.gl.UNSIGNED_INT, 100]);
  });

  it('a bucket of -1 binds no texture', () => {
    const r = rig();
    r.exec.execute(list([[3, -1, 1, 0, 0, 3]]), 1, r.ctx);
    expect(r.fake.count('bindTexture')).toBe(0);
    expect(r.fake.count('colorMask')).toBe(1);
  });

  it('`first` runs the list from that record on (one list in two segments): the draws and the summary count only the rest, and first >= count issues nothing', () => {
    const r = rig();
    const l = list([[0, 0, 1, 0, 0, 30], [0, 0, 2, 0, 0, 30], [0, 0, 3, 1, 30, 60], [0, 0, 4, 1, 30, 60], [0, 0, 5, 1, 90, 12]]);
    const sum = r.exec.execute(l, 5, r.ctx, 3);
    expect(sum.records).toBe(2);
    expect(sum.drawCalls).toBe(2);
    expect(r.fake.count('drawElements')).toBe(2);
    // the parts it drew are records 3 and 4 (parts 4 and 5): the uniform carries the part
    const parts = r.fake.log.filter((c) => c.name === 'uniform2i').map((c) => c.args[1]);
    expect(parts).toEqual([4, 5]);
    const before = r.fake.log.length;
    expect(r.exec.execute(l, 5, r.ctx, 5)).toMatchObject({ records: 0, drawCalls: 0 });
    expect(r.exec.execute(l, 3, r.ctx, 4)).toMatchObject({ records: 0, drawCalls: 0 });
    expect(r.fake.log.length).toBe(before);
  });

  it('an empty list issues nothing', () => {
    const r = rig();
    r.exec.execute(new Int32Array(0), 0, r.ctx);
    expect(r.fake.log.length).toBe(0);
  });
});

describe('acgl2 Executor: state set explicitly per pipeline', () => {
  it('a context three.js left mirrored, A2C-on, depthFunc NEVER and stencil-on is put right by the first pipeline, once', () => {
    const r = rig();
    const gl = r.fake.gl;
    gl.frontFace(gl.CW); gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE); gl.depthFunc(gl.NEVER); gl.enable(gl.STENCIL_TEST);
    r.cache.invalidate(); // the host's contract: we forget our shadow when three drew in between
    const mark = r.fake.log.length;
    r.exec.execute(list([[0, 0, 1, 0, 0, 3], [2, 0, 2, 0, 0, 3]]), 2, r.ctx);
    const after = r.fake.since(mark);
    expect(after.filter((c) => c.name === 'frontFace').map((c) => c.args[0])).toEqual([gl.CCW]);
    expect(after.filter((c) => c.name === 'depthFunc').map((c) => c.args[0])).toEqual([gl.LESS]);
    expect(after.filter((c) => c.name === 'disable').map((c) => c.args[0])).toEqual(expect.arrayContaining([gl.SAMPLE_ALPHA_TO_COVERAGE, gl.STENCIL_TEST]));
    // the second pipeline (alpha) re-issued none of the three: only one frontFace / depthFunc call in total
    expect(after.filter((c) => c.name === 'disable' && c.args[0] === gl.SAMPLE_ALPHA_TO_COVERAGE).length).toBe(1);
  });

  it('a pipeline carries its own depth func: ALWAYS on the punch, LEQUAL on a redraw pipeline, LESS on the rest', () => {
    const r = rig();
    const gl = r.fake.gl;
    r.exec.execute(list([[3, -1, 1, 0, 0, 3], [5, 0, 1, 0, 0, 3], [0, 0, 1, 0, 0, 3]]), 3, r.ctx);
    expect(r.fake.log.filter((c) => c.name === 'depthFunc').map((c) => c.args[0])).toEqual([gl.ALWAYS, gl.LEQUAL, gl.LESS]);
  });
});

describe('acgl2 Executor: calls per draw on a realistic list', () => {
  it('1000 sorted draws over ~10 buckets and 3 pipelines stay at or under 2.5 GL calls per draw', () => {
    const r = rig();
    const rows: number[][] = [];
    let part = 0;
    const group = (pipeline: number, bucket: number, n: number): void => {
      for (let i = 0; i < n; i++) rows.push([pipeline, bucket, part++, Math.floor(i / 10), (i % 25) * 30, 30 + (i % 7) * 3]);
    };
    for (let b = 0; b < 6; b++) group(0, b, 100);
    for (let b = 6; b < 8; b++) group(1, b, 100);
    for (let b = 8; b < 10; b++) group(2, b, 100);
    expect(rows.length).toBe(1000);
    const sum = r.exec.execute(list(rows), 1000, r.ctx);
    const callsPerDraw = r.cache.stats.glCalls / 1000;
    // Hand count: 16 setup + 2000 draw calls + 9 bucket changes (bindTexture only) + 4 (opaque->clip) + 3 (clip->alpha) = 2032.
    expect(r.cache.stats.glCalls).toBe(2032);
    expect(r.fake.log.length).toBe(2032);
    expect(callsPerDraw).toBeLessThanOrEqual(2.5);
    expect(sum.drawCalls).toBe(1000);
    // Published for the PR report.
    console.log(`acgl2 realistic list: ${r.cache.stats.glCalls} GL calls / 1000 draws = ${callsPerDraw.toFixed(3)} per draw`);
  });
});

describe('acgl2 Executor: coalesce (opt-in)', () => {
  const run = (parts: number[], coalesce: boolean) => {
    const r = rig({ coalesce });
    const l = list(parts.map((p) => [0, 0, p, 2, 12, 30]));
    const sum = r.exec.execute(l, parts.length, r.ctx);
    return { r, sum };
  };

  it('off by default: eight consecutive parts are eight draws', () => {
    const { r, sum } = run([5, 6, 7, 8, 9, 10, 11, 12], false);
    expect(r.fake.count('drawElements')).toBe(8);
    expect(r.fake.count('drawElementsInstanced')).toBe(0);
    expect(sum.coalescedRuns).toBe(0);
  });

  it('on: consecutive parts of one mesh batch and state become ONE instanced draw (uniform = base part)', () => {
    const { r, sum } = run([5, 6, 7, 8, 9, 10, 11, 12], true);
    expect(r.fake.count('drawElements')).toBe(0);
    const inst = r.fake.log.filter((c) => c.name === 'drawElementsInstanced');
    expect(inst.length).toBe(1);
    expect(inst[0].args[4]).toBe(8);
    expect(r.fake.log.find((c) => c.name === 'uniform2i')!.args.slice(1)).toEqual([5, 2]);
    expect(sum.coalescedRuns).toBe(1);
    expect(r.cache.stats.draws).toBe(1);
  });

  it('on: a gap in the part numbers, a different count or surface breaks the run', () => {
    const { r } = run([5, 6, 8, 9], true);
    expect(r.fake.count('drawElementsInstanced')).toBe(2);
    const r2 = rig({ coalesce: true });
    r2.exec.execute(list([[0, 0, 5, 2, 12, 30], [0, 0, 6, 2, 12, 33], [0, 0, 7, 3, 12, 33]]), 3, r2.ctx);
    expect(r2.fake.count('drawElementsInstanced')).toBe(0);
    expect(r2.fake.count('drawElements')).toBe(3);
  });

  it('on: triangles are counted per instance', () => {
    const { r } = run([5, 6, 7], true);
    expect(r.cache.stats.triangles).toBe(3 * 10);
  });
});

describe('acgl2 Executor: coalesce on the land pipeline', () => {
  it('blocks 5, 6, 7 on a shared mesh become one instanced draw whose uniform is the base block (the land shader adds gl_InstanceID)', () => {
    const r = rig({ coalesce: true });
    r.exec.execute(list([[4, 0, 5, 2, 0, 30], [4, 0, 6, 2, 0, 30], [4, 0, 7, 2, 0, 30]]), 3, r.ctx);
    const inst = r.fake.log.filter((c) => c.name === 'drawElementsInstanced');
    expect(inst.length).toBe(1);
    expect(inst[0].args[4]).toBe(3);
    expect(r.fake.log.find((c) => c.name === 'uniform2i')!.args.slice(1)).toEqual([5, 2]);
    expect(r.fake.count('uniform1i')).toBe(0); // land has no u_pass
  });
});

describe('acgl2 Executor: multidraw (opt-in)', () => {
  it('options are read through a getter and merged by setOptions (no public field to assign around setExecutorOptions)', () => {
    const r = rig({ multiExt: true });
    expect(r.exec.options).toEqual({ coalesce: false, multidraw: false });
    r.exec.setOptions({ multidraw: true });
    expect(r.exec.options).toEqual({ coalesce: false, multidraw: true });
    r.exec.setOptions({ coalesce: true });
    expect(r.exec.options).toEqual({ coalesce: true, multidraw: true });
    expect(Object.getOwnPropertyDescriptor(r.exec, 'options')).toBeUndefined(); // an accessor on the prototype, not an own data field
  });

  const rows = [[0, 0, 4, 1, 0, 30], [0, 0, 9, 1, 30, 60], [0, 0, 2, 1, 90, 12], [0, 0, 7, 2, 90, 12]];

  it('with the extension: runs sharing pipeline/bucket/surface become one multi-draw each, with a part table', () => {
    const r = rig({ multiExt: true, multidraw: true });
    const sum = r.exec.execute(list(rows), 4, r.ctx);
    const calls = r.fake.log.filter((c) => c.name === 'multiDrawElementsWEBGL');
    expect(calls.length).toBe(2);
    expect(calls[0].args[6]).toBe(3);
    expect(calls[1].args[6]).toBe(1);
    expect(Array.from(calls[0].args[1] as Int32Array).slice(0, 3)).toEqual([30, 60, 12]);
    expect(Array.from(calls[0].args[4] as Int32Array).slice(0, 3)).toEqual([0, 120, 360]);
    const tables = r.fake.log.filter((c) => c.name === 'uniform1iv');
    expect(Array.from(tables[0].args[1] as Int32Array).slice(0, 3)).toEqual([4, 9, 2]);
    expect(r.fake.count('drawElements')).toBe(0);
    expect(sum.multiRuns).toBe(2);
    expect(sum.multiFallback).toBe(false);
    // the multi program variant is the one in use
    const used = r.fake.log.filter((c) => c.name === 'useProgram').map((c) => (c.args[0] as { name: string }).name);
    expect(used).toEqual(['meshMulti']);
    expect(r.cache.stats.glCalls).toBe(r.fake.log.length);
  });

  it('without WEBGL_multi_draw: falls back to the plain loop and says so', () => {
    const r = rig({ multiExt: false, multidraw: true });
    const sum = r.exec.execute(list(rows), 4, r.ctx);
    expect(r.fake.count('multiDrawElementsWEBGL')).toBe(0);
    expect(r.fake.count('drawElements')).toBe(4);
    expect(sum.multiFallback).toBe(true);
    const used = r.fake.log.filter((c) => c.name === 'useProgram').map((c) => (c.args[0] as { name: string }).name);
    expect(used).toEqual(['mesh']);
  });

  it('a pipeline with no multi variant draws plainly even when multidraw is on', () => {
    const r = rig({ multiExt: true, multidraw: true });
    r.exec.execute(list([[3, -1, 1, 0, 0, 3], [3, -1, 2, 0, 3, 3]]), 2, r.ctx);
    expect(r.fake.count('multiDrawElementsWEBGL')).toBe(0);
    expect(r.fake.count('drawElements')).toBe(2);
  });

  it('a run longer than the part table splits', () => {
    const r = rig({ multiExt: true, multidraw: true });
    const many = Array.from({ length: 70 }, (_, i) => [0, 0, i, 1, i * 3, 3]);
    r.exec.execute(list(many), 70, r.ctx);
    const calls = r.fake.log.filter((c) => c.name === 'multiDrawElementsWEBGL');
    expect(calls.map((c) => c.args[6])).toEqual([64, 6]);
  });
});

describe('acgl2 Executor: the cell clip (partClip, BUG.outside-viewer-wall)', () => {
  /** parts 1, 2 stamped (group 1 = a rectangle, group 0 = empty), part 3 not stamped. */
  function clipOf(): PartClip {
    const group = new Int32Array(8), stamp = new Int32Array(8);
    stamp[1] = 5; group[1] = 1; stamp[2] = 5; group[2] = 0; stamp[4] = 4; group[4] = 1; // part 4 was stamped on an OLDER frame: unclipped now
    const rects = new Float64Array([1, 1, -1, -1, -0.5, -0.25, 0.5, 0.25]);
    return { group, stamp, now: 5, rects, width: 640, height: 480 };
  }
  /** The scissor state each draw ran under, in order: the box (x, y, w, h) or null for the test off. */
  function trace(r: Rig): Array<number[] | null> {
    const SC = r.fake.gl.SCISSOR_TEST;
    const out: Array<number[] | null> = [];
    let on = false, box: number[] = [];
    for (const c of r.fake.log) {
      if (c.name === 'enable' && c.args[0] === SC) on = true;
      else if (c.name === 'disable' && c.args[0] === SC) on = false;
      else if (c.name === 'scissor') box = c.args as number[];
      else if (c.name === 'drawElements' || c.name === 'drawElementsInstanced' || c.name === 'multiDrawElementsWEBGL') out.push(on ? [...box] : null);
    }
    return out;
  }

  it('each record draws under its part\'s group: a rectangle with a pixel margin, the empty box, or no scissor; equal neighbours share one switch; the test is off afterwards', () => {
    const r = rig();
    r.exec.partClip = clipOf();
    r.exec.execute(list([[0, 0, 1, 0, 0, 3], [0, 0, 1, 1, 3, 3], [0, 0, 2, 0, 6, 3], [0, 0, 3, 0, 9, 3], [0, 0, 4, 0, 12, 3], [0, 0, 1, 0, 15, 3]]), 6, r.ctx);
    expect(trace(r)).toEqual([[159, 179, 322, 122], [159, 179, 322, 122], [0, 0, 0, 0], null, null, [159, 179, 322, 122]]);
    expect(r.fake.gl.isEnabled(r.fake.gl.SCISSOR_TEST)).toBe(false);
    expect(r.fake.count('scissor')).toBe(3); // rectangle, empty, rectangle again: the run of equal groups and the unclipped run cost no call
  });

  it('without a partClip no scissor call is ever made, and a clip that stamped nothing this frame leaves every record unclipped', () => {
    const r = rig();
    r.exec.execute(list([[0, 0, 1, 0, 0, 3], [0, 0, 2, 0, 3, 3]]), 2, r.ctx);
    expect(r.fake.count('scissor')).toBe(0);
    expect(r.fake.log.some((c) => (c.name === 'enable' || c.name === 'disable') && c.args[0] === r.fake.gl.SCISSOR_TEST)).toBe(false);
    const c = clipOf(); c.now = 9;
    r.exec.partClip = c;
    r.fake.log.length = 0;
    r.exec.execute(list([[0, 0, 1, 0, 0, 3], [0, 0, 2, 0, 3, 3]]), 2, r.ctx);
    expect(trace(r)).toEqual([null, null]);
  });

  it('coalesce and multidraw never merge records of different groups', () => {
    for (const mode of ['coalesce', 'multidraw'] as const) {
      const r = rig({ multiExt: true, coalesce: mode === 'coalesce', multidraw: mode === 'multidraw' });
      const c = clipOf();
      c.stamp[5] = 5; c.group[5] = 1; c.stamp[6] = 5; c.group[6] = 0;
      r.exec.partClip = c;
      // parts 5 and 6 are consecutive with identical geometry (they would coalesce / share a multi-draw run), but sit in different groups
      r.exec.execute(list([[0, 0, 5, 0, 0, 3], [0, 0, 6, 0, 0, 3]]), 2, r.ctx);
      expect(trace(r), mode).toEqual([[159, 179, 322, 122], [0, 0, 0, 0]]);
    }
  });
});

describe('acgl2 Executor: the clip rectangle math (clipBox through partClip)', () => {
  /** One record whose part sits in group 1 = `rect` (NDC x0, y0, x1, y1) on a `w` x `h` target: the scissor box it drew under (null = none). */
  function boxFor(rect: number[], w: number, h: number): number[] | null {
    const r = rig();
    const group = new Int32Array(4), stamp = new Int32Array(4);
    stamp[1] = 1; group[1] = 1;
    r.exec.partClip = { group, stamp, now: 1, rects: new Float64Array([1, 1, -1, -1, ...rect]), width: w, height: h };
    r.exec.execute(list([[0, 0, 1, 0, 0, 3]]), 1, r.ctx);
    const calls = r.fake.log.filter((c) => c.name === 'scissor');
    return calls.length === 0 ? null : (calls[calls.length - 1].args as number[]);
  }

  it('an off-centre rectangle on a non-square target: bottom-left origin, X and Y not mirrored, a pixel of margin each side', () => {
    // (0.25, -0.75, 0.75, -0.25) on 800 x 600: x 0.625 -> 500, 0.875 -> 700; y 0.125 -> 75, 0.375 -> 225
    expect(boxFor([0.25, -0.75, 0.75, -0.25], 800, 600)).toEqual([499, 74, 202, 152]);
    // wide and short target: width and height are not swapped
    expect(boxFor([-0.5, -0.25, 0.5, 0.25], 1000, 200)).toEqual([249, 74, 502, 52]);
  });

  it('a rectangle past an edge is clamped to the target on every side', () => {
    expect(boxFor([-1.5, -2, 0.5, 0.25], 640, 480)).toEqual([0, 0, 481, 301]);   // low side
    expect(boxFor([0.5, 0.25, 1.5, 2], 640, 480)).toEqual([479, 299, 161, 181]); // high side
  });

  it('a rectangle wholly off the target is a box of no width; a zero-size one keeps its margin; an inverted one (either axis) is the empty box', () => {
    expect(boxFor([2, 2, 3, 3], 640, 480)).toEqual([959, 719, 0, 0]);
    expect(boxFor([0, 0, 0, 0], 640, 480)).toEqual([319, 239, 2, 2]);
    expect(boxFor([0.5, -0.5, -0.5, 0.5], 640, 480)).toEqual([0, 0, 0, 0]);  // x1 < x0
    expect(boxFor([-0.5, 0.5, 0.5, -0.5], 640, 480)).toEqual([0, 0, 0, 0]);  // y1 < y0
  });

  it('a draw that throws midway still turns the scissor test off (the clip never leaks into the host\'s next pass)', () => {
    const r = rig();
    const c = { group: new Int32Array(4), stamp: new Int32Array(4), now: 1, rects: new Float64Array([1, 1, -1, -1, -0.5, -0.25, 0.5, 0.25]), width: 640, height: 480 };
    c.stamp[1] = 1; c.group[1] = 1;
    r.exec.partClip = c;
    const ctx = { ...r.ctx, bucketTexture: (b: number) => { if (b === 1) throw new Error('boom'); return r.ctx.bucketTexture(b); } };
    expect(() => r.exec.execute(list([[0, 0, 1, 0, 0, 3], [0, 1, 1, 0, 3, 3]]), 2, ctx)).toThrow('boom');
    expect(r.fake.gl.isEnabled(r.fake.gl.SCISSOR_TEST)).toBe(false);
  });
});

describe('acgl2 Executor: the V4 detail-fade programs', () => {
  const FADE = 1 << 24; // a fade code in bits 24 and up of the surface slot
  function fadeRig(multiExt: boolean) {
    const r = rig({ multiExt, multidraw: multiExt });
    const fade = prog('meshFade'), fadeMulti = prog('meshMultiFade');
    for (const pl of r.pipelines) if (pl.program.name === 'mesh') { pl.programFade = fade; pl.programMultiFade = fadeMulti; }
    return r;
  }
  /** The program handles `useProgram` bound, in order. */
  const used = (r: Rig): string[] => r.fake.log.filter((c) => c.name === 'useProgram').map((c) => (c.args[0] as { name: string }).name);

  it('a record with a fade code binds the fade program, a plain record the plain one, and a list with no code never touches a fade program', () => {
    const r = fadeRig(false);
    r.exec.execute(list([[0, 0, 1, 0, 0, 30], [0, 0, 2, 0 | FADE, 0, 30], [0, 0, 3, 1 | (FADE * 3), 30, 60], [0, 0, 4, 1, 30, 60]]), 4, r.ctx);
    expect(used(r)).toEqual(['mesh', 'meshFade', 'mesh']);
    const r2 = fadeRig(false);
    r2.exec.execute(list([[0, 0, 1, 0, 0, 30], [0, 0, 2, 1, 30, 60]]), 2, r2.ctx);
    expect(used(r2)).toEqual(['mesh']);
  });
  it('a coded record whose pipeline has no fade program is not drawn by the plain program', () => {
    const r = rig();
    r.exec.execute(list([[0, 0, 1, 0, 0, 30], [0, 0, 2, 0 | FADE, 0, 30], [0, 0, 3, 1, 30, 60]]), 3, r.ctx);
    expect(r.fake.log.filter((c) => c.name === 'drawElements').length).toBe(2); // the coded record is skipped
  });
  it('multidraw: coded records take the gl_DrawID fade program and never share a run with plain ones', () => {
    const r = fadeRig(true);
    r.exec.execute(list([[0, 0, 1, 0, 0, 30], [0, 0, 2, 0, 0, 30], [0, 0, 3, 0 | FADE, 0, 30], [0, 0, 4, 0 | FADE, 0, 30]]), 4, r.ctx);
    expect(used(r)).toEqual(['meshMulti', 'meshMultiFade']);
  });
});
