/**
 * gl-call-census: the page instrument (tools/lib/gl-call-census.ts) run against a fake WebGL context whose methods are spies, a fake renderer (render a prototype
 * method) and a fake acgl2 instance (C1b-3f-5: a server object is drawn by acgl2's Executor, from draw lists whose records are 6 int32 each; the census wraps
 * `executor.execute` and `drawShadowCasters`).
 * The page task is a source string, so each test evaluates that very string with a fake `window` and `requestAnimationFrame` (the same text the game page gets).
 *
 * The fake game draws one scripted frame per requestAnimationFrame callback, BEFORE the census's own tick (the same order a game callback registered first gets),
 * so every expected count below is known from the script, not from the code under test.
 */
import { describe, expect, it } from 'vitest';
import { GL_GROUPS, formatCensus, glCensusTask, type GlCensusResult } from '../tools/lib/gl-call-census.ts';
import { REC_INTS, REC_PART, REC_PIPELINE } from '../packages/acgl2/src/draw/Executor.ts';
import { PIPE_LAND, PIPE_PUNCH } from '../packages/acgl2/src/draw/Pipelines.ts';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_FRAMES, DEFAULT_OUT_DIR, EXIT_NO_ATTRIBUTION, EXIT_REFUSED, EXIT_USAGE, main, parseArgs, runCensus, type CensusDeps } from '../tools/gl-call-census.ts';
import type { PerfScenario } from '../tools/lib/perf-scenario.ts';

type Call = { name: string; thisIsGl: boolean; args: unknown[] };

/** A context whose methods live on the prototype (as WebGL2RenderingContext's do), except `getParameter`, an own property, and `canvas`, an accessor that must never be read. */
class FakeGL {
  calls: Call[] = [];
  multi: FakeMultiDraw | null = new FakeMultiDraw(this);
  extRequests: string[] = [];
  getExtension(name: string): FakeMultiDraw | null { this.extRequests.push(name); return name === 'WEBGL_multi_draw' ? this.multi : null; }
  constructor() {
    // An own method, so restoration has to put an own property back and not delete it.
    Object.defineProperty(this, 'getParameter', { value: this.rec('getParameter', 7), configurable: true, writable: true, enumerable: true });
  }
  get canvas(): never { throw new Error('the instrument read an accessor'); }
  rec(name: string, ret: unknown = undefined): (...a: unknown[]) => unknown {
    const self = this;
    return function (this: unknown, ...a: unknown[]) { self.calls.push({ name, thisIsGl: this === self, args: a }); return ret; };
  }
}
// The spy methods are installed on the prototype below; this declares them for the type checker.
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
interface FakeGL { useProgram(...a: unknown[]): unknown; bindVertexArray(...a: unknown[]): unknown; uniform1f(...a: unknown[]): unknown; uniformMatrix4fv(...a: unknown[]): unknown; drawElements(...a: unknown[]): unknown; enable(...a: unknown[]): unknown; depthFunc(...a: unknown[]): unknown; bindFramebuffer(...a: unknown[]): unknown }
const GL_METHODS = ['drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced', 'drawBuffers', 'useProgram', 'bindTexture', 'activeTexture',
  'bindVertexArray', 'bindBuffer', 'bufferData', 'uniform1f', 'uniform1i', 'uniformMatrix4fv', 'uniformBlockBinding', 'enable', 'disable', 'depthFunc', 'blendFunc', 'bindFramebuffer', 'clear'];
for (const m of GL_METHODS) Object.defineProperty(FakeGL.prototype, m, {
  value: function (this: FakeGL, ...a: unknown[]) { this.calls.push({ name: m, thisIsGl: true, args: a }); return `ret:${m}`; }, configurable: true, writable: true,
});

/** The WEBGL_multi_draw extension: a SEPARATE object (methods on its prototype), as the browser hands it out; three calls it, never the context. */
class FakeMultiDraw {
  constructor(private gl: FakeGL) {}
  multiDrawElementsWEBGL(...a: unknown[]): string { this.gl.calls.push({ name: 'multiDrawElementsWEBGL', thisIsGl: false, args: a }); return 'ret:multiDraw'; }
  multiDrawArraysWEBGL(...a: unknown[]): string { this.gl.calls.push({ name: 'multiDrawArraysWEBGL', thisIsGl: false, args: a }); return 'ret:multiDrawArrays'; }
}
const MULTI_KEYS = ['multiDrawElementsWEBGL', 'multiDrawArraysWEBGL'];

/** The band the fake world's server objects live in: part rows below this are dynamic (objects, held items, default-animation statics). */
const DYN_CAP = 100;
const REC_BUCKET = 1;
/** One draw-list record: [pipeline, bucket, part, surfaceSlot, firstIndex, count]. Bucket 9 draws through the multi-draw extension, like a coalesced run. */
const rec = (pipeline: number, part: number, bucket = 0): number[] => { const r = new Array<number>(REC_INTS).fill(0); r[REC_PIPELINE] = pipeline; r[REC_PART] = part; r[REC_BUCKET] = bucket; return r; };
const toList = (rs: number[][]): Int32Array => Int32Array.from(rs.flat());
const PIPE_OPAQUE = 0, PIPE_OTHER = 7;
/**
 * The scripted main list (7 records, 4 runs once split by kind):
 *   [obj part 5, obj part 7] | [land block 3 (part < DYN_CAP, exempt), static part 150, punch row part 2 (exempt)] | [obj part 9 (multi-draw), band cell pipeline part 10] | -
 * objects = 4 (the band, whatever its pipeline but land/punch), frame = 3. The cell record in the band is the documented over-count (a default-animation static).
 */
const MAIN = [rec(PIPE_OPAQUE, 5), rec(PIPE_OPAQUE, 7), rec(PIPE_LAND, 3), rec(PIPE_OPAQUE, 150), rec(PIPE_PUNCH, 2), rec(PIPE_OPAQUE, 9, 9), rec(PIPE_OTHER, 10)];
/** The caster list: a band record and a static one, both `shadow` whatever they are. */
const CASTERS = [rec(PIPE_OPAQUE, 5), rec(PIPE_OPAQUE, 150)];

/** The renderer: render is a prototype method, as three's. The acgl2 draw happens inside it (the host's frame), through the instance's executor. */
class FakeRenderer {
  constructor(public gl: FakeGL, public inst: FakeInst | null) {}
  getContext(): FakeGL { return this.gl; }
  render(): string {
    this.gl.enable(1); this.gl.depthFunc(2);
    const inst = this.inst;
    if (inst) {
      inst.drawShadowCasters?.();
      try { inst.executor.execute(toList(MAIN), MAIN.length, {}, 0); } catch { /* the draw failed */ }
    }
    this.gl.bindFramebuffer(0, null);
    return 'rendered';
  }
}

interface ExecSummary { records: number; drawCalls: number; coalescedRuns: number; multiRuns: number; multiFallback: boolean }
/** The executor: the real one's contract (a range [first, recordCount), one REUSED summary object) with the GL calls of a draw: 5 per record. */
class FakeExecutor {
  readonly sum: ExecSummary = { records: 0, drawCalls: 0, coalescedRuns: 0, multiRuns: 0, multiFallback: false };
  executed: Array<[number, number]> = [];
  throwAtFirst: number | null = null;
  private readonly ext: FakeMultiDraw | null;
  constructor(private gl: FakeGL) { this.ext = gl.getExtension('WEBGL_multi_draw'); } // the game caches it once, as three did
  execute(list: Int32Array, recordCount: number, _ctx: unknown, first = 0): ExecSummary {
    const sum = this.sum;
    sum.records = Math.max(0, recordCount - first); sum.drawCalls = 0; sum.coalescedRuns = 0; sum.multiRuns = 0; sum.multiFallback = false;
    this.executed.push([first, recordCount]);
    if (this.throwAtFirst === first) throw new Error('boom');
    const gl = this.gl;
    for (let i = first; i < recordCount; i++) {
      gl.useProgram('prog'); gl.bindVertexArray('vao'); gl.uniform1f(1, 1); gl.uniformMatrix4fv(2, false, []);
      const bucket = list[i * REC_INTS + REC_BUCKET];
      const ext = this.ext;
      if (bucket === 9 && ext) { ext.multiDrawElementsWEBGL([0], [6], 1); sum.multiRuns++; } else gl.drawElements(4, 6, 5123, 0);
      sum.drawCalls++;
    }
    return sum;
  }
}
class FakeInst {
  readonly executor: FakeExecutor;
  readonly world = { dynCap: DYN_CAP };
  drawShadowCasters?: () => void;
  constructor(public gl: FakeGL, shadow: boolean) {
    this.executor = new FakeExecutor(gl);
    if (shadow) this.drawShadowCasters = () => { gl.enable(5); this.executor.execute(toList(CASTERS), CASTERS.length, {}, 0); };
  }
}

interface World {
  win: Record<string, unknown>; gl: FakeGL; renderer: FakeRenderer; inst: FakeInst | null;
  raf: (cb: () => void) => void; run: (frames: number, to?: { timeoutMs?: number }) => Promise<GlCensusResult>; src: (frames: number) => string;
}

/** Per frame: enable, depthFunc, [shadow: enable + 2 casters], 7 main records (5 calls each, one through the multi-draw extension), bindFramebuffer. */
function makeWorld(opts: { noAcgl2?: boolean; frameHook?: () => void; rafThrowsAt?: number; noExt?: boolean; shadow?: boolean; rafNever?: boolean } = {}): World {
  const gl = new FakeGL();
  if (opts.noExt) gl.multi = null;
  const inst = opts.noAcgl2 ? null : new FakeInst(gl, !!opts.shadow);
  const renderer = new FakeRenderer(gl, inst);
  const acgl2 = inst ? { debugInstance: () => inst, stats: {} } : undefined;
  const win: Record<string, unknown> = { __ac: { sceneManager: { renderer }, ...(acgl2 ? { acgl2 } : {}) } };
  let rafCalls = 0;
  const raf = (cb: () => void): void => { if (opts.rafNever) return; if (opts.rafThrowsAt !== undefined && ++rafCalls === opts.rafThrowsAt) throw new Error('page fell over'); setTimeout(() => { opts.frameHook?.(); if (typeof (renderer as { render?: unknown }).render === 'function') renderer.render(); cb(); }, 0); };
  const src = (frames: number, to?: { timeoutMs?: number }): string => glCensusTask(frames, to);
  const run = (frames: number, to?: { timeoutMs?: number }): Promise<GlCensusResult> =>
    new Function('window', 'requestAnimationFrame', `return ${src(frames, to)}`)(win, raf) as Promise<GlCensusResult>;
  return { win, gl, renderer, inst, raf, run, src };
}

/** Everything restoration must preserve: every property of the context along its chain, plus the renderer's. */
function ownness(o: object, keys: string[]): Record<string, { own: boolean; value: unknown }> {
  const out: Record<string, { own: boolean; value: unknown }> = {};
  for (const k of keys) out[k] = { own: Object.prototype.hasOwnProperty.call(o, k), value: (o as Record<string, unknown>)[k] };
  return out;
}
const GL_KEYS = [...GL_METHODS, 'getParameter'];
const RENDERER_KEYS = ['render', 'getContext'];
const INST_KEYS = ['drawShadowCasters'];
const EXEC_KEYS = ['execute'];

describe('gl call census: counts per method', () => {
  it('counts every method call per frame, summed over the recording, by exact script', async () => {
    const w = makeWorld();
    const r = await w.run(5);
    expect(r.frames).toBe(5);
    expect(r.series.total).toHaveLength(5);
    // Per frame: 7 executor records x (useProgram, bindVertexArray, uniform1f, uniformMatrix4fv, draw) + enable, depthFunc, bindFramebuffer.
    // The bucket-9 record is a multiDraw call on the extension object: 6 drawElements (3 objects, 3 frame) + 1 multiDraw (objects).
    expect(r.methods.drawElements).toEqual({ objects: 3 * 5, frame: 3 * 5, shadow: 0 });
    expect(r.methods.multiDrawElementsWEBGL).toEqual({ objects: 5, frame: 0, shadow: 0 });
    expect(r.methods.useProgram).toEqual({ objects: 4 * 5, frame: 3 * 5, shadow: 0 });
    expect(r.methods.uniformMatrix4fv).toEqual({ objects: 20, frame: 15, shadow: 0 });
    expect(r.methods.enable).toEqual({ objects: 0, frame: 5, shadow: 0 });
    expect(r.methods.depthFunc).toEqual({ objects: 0, frame: 5, shadow: 0 });
    expect(r.methods.bindFramebuffer).toEqual({ objects: 0, frame: 5, shadow: 0 });
    expect(r.series.total.every((t) => t === 7 * 5 + 3)).toBe(true);
    expect(r.series.draws.every((d) => d === 7)).toBe(true);
    expect(r.renderCalls).toBe(5);
    // A method the script never calls is absent, not zero-padded noise.
    expect(r.methods.drawArrays).toBeUndefined();
  });

  it('groups: draws, programs, uniforms, textures, vaos, buffers and state land in their own group', async () => {
    const w = makeWorld({ frameHook: () => {
      const g = w.gl as unknown as Record<string, (...a: unknown[]) => unknown>;
      g.drawArraysInstanced(); w.gl.multi!.multiDrawArraysWEBGL(); g.drawBuffers(); g.bindTexture(); g.activeTexture(); g.bindBuffer(); g.bufferData(); g.uniform1i(); g.uniformBlockBinding(); g.blendFunc(); g.disable(); g.clear();
    } });
    const r = await w.run(2);
    const f = (g: string): number => r.groups[g as keyof typeof r.groups].objects + r.groups[g as keyof typeof r.groups].frame;
    expect(f('draws')).toBe(2 * (7 + 2));      // 6 drawElements + 1 multiDrawElementsWEBGL (extension) + drawArraysInstanced + multiDrawArraysWEBGL (extension); drawBuffers is NOT a draw
    expect(f('programs')).toBe(2 * 7);
    expect(f('uniforms')).toBe(2 * (7 + 7 + 1)); // uniform1f x7, uniformMatrix4fv x7, uniform1i; uniformBlockBinding is not an upload
    expect(f('textures')).toBe(2 * 2);
    expect(f('vaos')).toBe(2 * 7);
    expect(f('buffers')).toBe(2 * 2);
    expect(f('state')).toBe(2 * (2 + 2));      // enable, depthFunc + blendFunc, disable
    expect(f('other')).toBe(2 * (1 + 1 + 1 + 1)); // drawBuffers, uniformBlockBinding, clear, bindFramebuffer
    expect(Object.keys(r.groups)).toEqual([...GL_GROUPS]);
  });

  it('forwards this, arguments and the return value of the original, and a range split into runs answers with the totals of the whole range', async () => {
    let ret: ExecSummary | undefined; let whole: ExecSummary | undefined; let glRet: unknown; let own: unknown; let empty: ExecSummary | undefined;
    const w = makeWorld({ frameHook: () => {
      const ex = w.inst!.executor;
      ret = ex.execute(toList(MAIN), 1, { tag: 'ctx' }, 0);
      whole = { ...ex.execute(toList(MAIN), MAIN.length, {}, 0) };
      empty = { ...ex.execute(toList(MAIN), 0, {}, 0) };
      const g = w.gl as unknown as Record<string, (...a: unknown[]) => unknown>;
      glRet = g.uniform1i(9, 8); own = g.getParameter();
    } });
    await w.run(1);
    expect(ret).toBe(w.inst!.executor.sum); // the executor's own reused summary object, as an unwrapped call hands back
    expect(whole).toEqual({ records: 7, drawCalls: 7, coalescedRuns: 0, multiRuns: 1, multiFallback: false }); // the three runs the census cut the range into, summed
    expect(empty!.records).toBe(0);
    expect(glRet).toBe('ret:uniform1i');
    expect(own).toBe(7); // the OWN getParameter keeps its own answer through the wrapper
    expect(w.gl.calls.some((c) => c.name === 'uniform1i' && c.thisIsGl && c.args[0] === 9 && c.args[1] === 8)).toBe(true);
    // the census splits at the kind boundaries only, runs each once, and an empty range runs once: the hook's calls [0,1), [0,7) as three runs, [0,0) come first
    expect(w.inst!.executor.executed.slice(0, 5)).toEqual([[0, 1], [0, 2], [2, 5], [5, 7], [0, 0]]);
  });
});

describe('gl call census: bucket attribution', () => {
  it('records of the dynamic band (objects, held items) are `objects`; land blocks, punch rows, static parts past the band and frame state are `frame`', async () => {
    const w = makeWorld();
    const r = await w.run(3);
    // objects: part 5, part 7, part 9 (multi-draw), band cell pipeline part 10; frame: land block 3 (below dynCap, exempt), static part 150, punch part 2 (exempt)
    expect(r.attribution).toEqual({ executor: true, dynCap: DYN_CAP, shadow: false, records: { objects: 4 * 3, frame: 3 * 3, shadow: 0 } });
    expect(r.series.drawsObjects).toEqual([4, 4, 4]);
    expect(r.series.objects.every((o) => o === 4 * 5)).toBe(true);
    // enable / depthFunc / bindFramebuffer are made outside any executor run.
    expect(r.methods.enable.objects).toBe(0);
    expect(r.groups.state.objects).toBe(0);
    // the multi-draw record is attributed through the extension object too
    expect(r.methods.multiDrawElementsWEBGL.objects).toBe(3);
  });

  it('the discriminating negative: a draw below the band that is a land block or punch row, and a static past it, never reaches objects', async () => {
    const w = makeWorld();
    const list = toList([rec(PIPE_LAND, 0), rec(PIPE_PUNCH, 0), rec(PIPE_OPAQUE, DYN_CAP), rec(PIPE_OPAQUE, DYN_CAP - 1)]);
    w.renderer.render = function (this: FakeRenderer) { this.inst!.executor.execute(list, 4, {}, 0); return 'x'; };
    const r = await w.run(2);
    expect(r.attribution.records).toEqual({ objects: 1 * 2, frame: 3 * 2, shadow: 0 }); // only the last (part DYN_CAP - 1, opaque) is the band's
    expect(r.series.drawsObjects).toEqual([1, 1]);
  });

  it('a page without an acgl2 executor attributes nothing: every call is `frame`, and the census says so', async () => {
    const w = makeWorld({ noAcgl2: true, frameHook: () => { w.gl.drawElements(); } });
    const r = await w.run(2);
    expect(r.attribution).toEqual({ executor: false, dynCap: 0, shadow: false, records: { objects: 0, frame: 0, shadow: 0 } });
    expect(r.methods.drawElements).toEqual({ objects: 0, frame: 2, shadow: 0 });
    expect(r.groups.draws.objects).toBe(0);
    expect(formatCensus(r).join('\n')).toMatch(/attribution OFF/);
  });

  it('everything inside drawShadowCasters is `shadow`, whatever record it draws (a band record and a static alike), and the bucket reverts after it', async () => {
    const w = makeWorld({ shadow: true });
    const r = await w.run(3);
    expect(r.attribution.shadow).toBe(true);
    // Shadow pass per frame: enable(5) + 2 caster records of 5 calls each. The main pass is unchanged.
    expect(r.attribution.records).toEqual({ objects: 4 * 3, frame: 3 * 3, shadow: 2 * 3 });
    expect(r.methods.enable).toEqual({ objects: 0, frame: 3, shadow: 3 }); // the pass's enable(5) is shadow, the main pass's is frame
    expect(r.methods.drawElements).toEqual({ objects: 3 * 3, frame: 3 * 3, shadow: 2 * 3 });
    expect(r.series.drawsShadow).toEqual([2, 2, 2]);
    expect(r.series.drawsObjects).toEqual([4, 4, 4]);
    expect(r.groups.draws.shadow).toBe(6);
    // the caster list [0,2) is run whole (never split by kind); every other range is one of the main list's three runs
    const seen = new Set(w.inst!.executor.executed.map(([a, b]) => `${a}-${b}`));
    expect([...seen].sort()).toEqual(['0-2', '2-5', '5-7']);
    expect(w.inst!.executor.executed.filter(([a, b]) => a === 0 && b === 2).length).toBe(2 * (r.frames + 1)); // each frame: the caster list and the main list's first run
  });

  it('without drawShadowCasters the shadow bucket is off and reported so', async () => {
    const r = await makeWorld().run(1);
    expect(r.attribution.shadow).toBe(false);
    expect(r.attribution.records.shadow).toBe(0);
  });

  it('the bucket reverts after each run (a call after it is `frame` again), also when the executor throws', async () => {
    const w = makeWorld();
    w.inst!.executor.throwAtFirst = 0; // the first run (objects) throws; the host catches it and goes on to bindFramebuffer
    const r = await w.run(2);
    expect(r.methods.bindFramebuffer).toEqual({ objects: 0, frame: 2, shadow: 0 });
    expect(r.methods.enable).toEqual({ objects: 0, frame: 2, shadow: 0 });
  });
});

describe('gl call census: restoration', () => {
  it('puts every wrapped method back exactly: own-ness and identity, for the context and the renderer', async () => {
    const w = makeWorld();
    const beforeGl = ownness(w.gl, GL_KEYS); const beforeR = ownness(w.renderer, RENDERER_KEYS);
    const beforeInst = ownness(w.inst!, INST_KEYS); const beforeExec = ownness(w.inst!.executor, EXEC_KEYS);
    const glDescGetParameter = Object.getOwnPropertyDescriptor(w.gl, 'getParameter');
    const r = await w.run(3);
    expect(r.wrapped).toBeGreaterThan(10);
    const afterGl = ownness(w.gl, GL_KEYS); const afterR = ownness(w.renderer, RENDERER_KEYS);
    for (const k of GL_KEYS) { expect(afterGl[k].own, `own-ness of gl.${k}`).toBe(beforeGl[k].own); expect(afterGl[k].value, `identity of gl.${k}`).toBe(beforeGl[k].value); }
    for (const k of RENDERER_KEYS) { expect(afterR[k].own, `own-ness of renderer.${k}`).toBe(beforeR[k].own); expect(afterR[k].value, `identity of renderer.${k}`).toBe(beforeR[k].value); }
    expect(beforeGl.getParameter.own).toBe(true);
    expect(beforeGl.drawElements.own).toBe(false);
    expect(beforeR.render.own).toBe(false);
    expect(beforeExec.execute.own).toBe(false);
    expect(ownness(w.inst!.executor, EXEC_KEYS)).toEqual(beforeExec);
    expect(ownness(w.inst!, INST_KEYS)).toEqual(beforeInst);
    expect(Object.getOwnPropertyDescriptor(w.gl, 'getParameter')).toEqual(glDescGetParameter);
    // Calls after the census are not counted: the wrapper is gone (a second census sees only its own frames).
    const r2 = await w.run(2);
    expect(r2.methods.drawElements).toEqual({ objects: 3 * 2, frame: 3 * 2, shadow: 0 });
    expect(r2.renderCalls).toBe(2);
  });

  it('restores also when the recording throws part-way', async () => {
    const o = { rafThrowsAt: 3 as number | undefined };
    const w = makeWorld(o);
    const beforeGl = ownness(w.gl, GL_KEYS); const beforeR = ownness(w.renderer, RENDERER_KEYS);
    await expect(w.run(10)).rejects.toThrow('page fell over');
    expect(ownness(w.gl, GL_KEYS)).toEqual(beforeGl);
    expect(ownness(w.renderer, RENDERER_KEYS)).toEqual(beforeR);
    expect('__glCensusActive' in w.win).toBe(false);
    // And a later census can run: the guard against double installation was released.
    o.rafThrowsAt = undefined;
    expect((await w.run(1)).frames).toBe(1);
  });

  it('leaves no property behind on the page after a successful run', async () => {
    const w = makeWorld();
    await w.run(2);
    expect('__glCensusActive' in w.win).toBe(false);
  });

  it('wraps the draw extension object and restores it exactly (own-ness and identity)', async () => {
    const w = makeWorld();
    const ext = w.gl.multi!;
    const before = ownness(ext, MULTI_KEYS);
    const r = await w.run(3);
    expect(r.extensionsWrapped).toEqual(['WEBGL_multi_draw']);
    expect(before.multiDrawElementsWEBGL.own).toBe(false);
    expect(ownness(ext, MULTI_KEYS)).toEqual(before);
    expect(w.gl.getExtension('WEBGL_multi_draw')).toBe(ext);
    // After the census a multiDraw is not counted any more.
    const r2 = await w.run(1);
    expect(r2.methods.multiDrawElementsWEBGL).toEqual({ objects: 1, frame: 0, shadow: 0 });
  });

  it('asks the context only for WEBGL_multi_draw: the census never enables an extension the game does not use', async () => {
    const w = makeWorld();
    w.gl.extRequests.length = 0; // drop the renderer's own construction-time request
    await w.run(2);
    expect(w.gl.extRequests).toEqual(['WEBGL_multi_draw']);
  });

  it('restores the extension methods, drawShadowCasters and execute when the recording throws', async () => {
    const o = { rafThrowsAt: 3 as number | undefined };
    const w = makeWorld({ ...o, shadow: true });
    const smBefore = ownness(w.inst!, INST_KEYS); const exBefore = ownness(w.gl.multi!, MULTI_KEYS); const ecBefore = ownness(w.inst!.executor, EXEC_KEYS);
    await expect(w.run(10)).rejects.toThrow('page fell over');
    expect(ownness(w.inst!, INST_KEYS)).toEqual(smBefore);
    expect(ownness(w.inst!.executor, EXEC_KEYS)).toEqual(ecBefore);
    expect(ownness(w.gl.multi!, MULTI_KEYS)).toEqual(exBefore);
  });

  it('a window whose requestAnimationFrame never fires ends by timeout, restores everything and clears the flag', async () => {
    const w = makeWorld({ rafNever: true, shadow: true });
    const beforeGl = ownness(w.gl, GL_KEYS); const beforeR = ownness(w.renderer, RENDERER_KEYS); const exBefore = ownness(w.gl.multi!, MULTI_KEYS);
    await expect(w.run(10, { timeoutMs: 40 })).rejects.toThrow(/requestAnimationFrame did not advance/);
    expect(ownness(w.gl, GL_KEYS)).toEqual(beforeGl);
    expect(ownness(w.renderer, RENDERER_KEYS)).toEqual(beforeR);
    expect(ownness(w.gl.multi!, MULTI_KEYS)).toEqual(exBefore);
    expect('__glCensusActive' in w.win).toBe(false);
  });

  it('refuses a second census while one is installed', async () => {
    const w = makeWorld();
    w.win.__glCensusActive = true;
    await expect(w.run(1)).rejects.toThrow(/already installed/);
  });
});

describe('gl call census: missing pieces', () => {
  it('a context without some methods does not throw and lists the expected ones it lacks', async () => {
    const w = makeWorld();
    for (const k of ['drawArrays', 'uniform1i']) Object.defineProperty(w.gl, k, { value: undefined, configurable: true, writable: true });
    const r = await w.run(2);
    expect(r.missing).toEqual(expect.arrayContaining(['drawArrays', 'uniform1i']));
    expect(r.missing).not.toContain('drawElements');
    expect(r.frames).toBe(2);
    expect(r.methods.drawElements).toBeDefined();
  });

  it('a context without the draw extension records without it and says so', async () => {
    const w = makeWorld({ noExt: true });
    const r = await w.run(2);
    expect(r.extensionsWrapped).toEqual([]);
    expect(r.methods.multiDrawElementsWEBGL).toBeUndefined();
    expect(r.methods.drawElements).toEqual({ objects: 4 * 2, frame: 3 * 2, shadow: 0 }); // the multi-draw record falls back to drawElements in the fake
  });

  it('a renderer without render, and a world without acgl2, still record', async () => {
    const w = makeWorld({ noAcgl2: true, frameHook: () => { w.gl.drawElements(); } });
    Object.defineProperty(w.renderer, 'render', { value: undefined, configurable: true, writable: true });
    const r = await w.run(2);
    expect(r.renderCalls).toBe(0);
    expect(r.methods.drawElements).toEqual({ objects: 0, frame: 2, shadow: 0 });
  });

  it('throws a clear error, and installs nothing, when the renderer is missing', async () => {
    const w = makeWorld();
    (w.win.__ac as { sceneManager: { renderer: unknown } }).sceneManager.renderer = null;
    await expect(w.run(1)).rejects.toThrow(/renderer is missing/);
    expect(w.win.__glCensusActive).toBeUndefined();
  });
});

describe('gl call census: CLI plumbing', () => {
  it('parseArgs: defaults, --frames, repeated --param and bad input', () => {
    const o = parseArgs(['--scenario', 'town-40fps']);
    expect(o).toMatchObject({ scenario: 'town-40fps', frames: DEFAULT_FRAMES, outDir: DEFAULT_OUT_DIR, json: false, params: [] });
    expect(DEFAULT_FRAMES).toBe(120);
    expect(parseArgs(['--scenario', 's', '--frames', '30', '--param', 'objbatch=0', '--param', 'x=1']).params).toEqual(['objbatch=0', 'x=1']);
    expect(() => parseArgs([])).toThrow(/--scenario/);
    expect(() => parseArgs(['--scenario', 's', '--frames', '0'])).toThrow(/--frames/);
    expect(() => parseArgs(['--scenario', 's', '--bogus', '1'])).toThrow(/unknown flag/);
  });

  it('--help prints usage and exits 0 without a browser; bad arguments exit 64', async () => {
    const logs: string[] = []; const orig = console.log; const origErr = console.error;
    console.log = (s: string) => { logs.push(String(s)); }; console.error = () => undefined;
    try {
      expect(await main(['--help'])).toBe(0);
      expect(await main([])).toBe(EXIT_USAGE);
    } finally { console.log = orig; console.error = origErr; }
    expect(logs.join('\n')).toMatch(/usage: gl-call-census --scenario/);
  });

  it('formatCensus prints the attribution line, the group rows and the busiest methods', async () => {
    const r = await makeWorld().run(4);
    const text = formatCensus(r).join('\n');
    expect(text).toMatch(/4 frames, 4 renderer\.render calls/);
    expect(text).toMatch(/executor records\/frame: objects 4\.0, frame 3\.0, shadow 0\.0/);
    expect(text).toMatch(/draws\s+4\.0\s+3\.0\s+0\.0\s+7.0/);
  });
});

describe('gl call census: runCensus exit codes, file and cleanup order', () => {
  const opts = (outDir: string) => ({ scenario: 'town-40fps', frames: 4, outDir, json: false, attended: false, params: ['objbatch=0'] });
  const RENDERER = { gpu: 'ANGLE (fake hardware)', canvas: { width: 10, height: 10 }, dpr: 1, pixelRatio: 1 };

  async function fixture(over: { goto?: CensusDeps['goto']; runLive?: CensusDeps['runLive']; evaluate?: (js: string) => Promise<unknown>; loadScenario?: CensusDeps['loadScenario'] } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'glcensus-'));
    const canned = await makeWorld().run(3);
    const order: string[] = []; const logs: string[] = [];
    let lived = 0;
    const deps: CensusDeps = {
      openSession: async () => ({ page: { evaluate: over.evaluate ?? (async (js: string) => (js.includes('UNMASKED') ? RENDERER : canned)), waitForTimeout: async () => undefined }, close: async () => { order.push('close'); } }),
      closeOwnPages: async () => { order.push('closeOwnPages'); },
      loadScenario: over.loadScenario ?? ((name) => ({ name, pins: {} }) as unknown as PerfScenario),
      goto: over.goto ?? (async () => ({ arrived: true, report: { held: true, checks: [] } }) as never),
      runLive: over.runLive ?? (async (fn) => { lived++; return fn({} as never); }),
      now: () => new Date('2026-12-05T10:11:12.345Z'), log: (m) => { logs.push(m); },
    };
    return { dir, deps, order, logs, lived: () => lived };
  }

  it('success: exit 0, the JSON file is written once, close runs before closeOwnPages', async () => {
    const f = await fixture();
    try {
      const out = await runCensus(opts(f.dir), f.deps);
      expect(out.exitCode).toBe(0);
      expect(readdirSync(f.dir)).toEqual(['gl-census-20261205T101112Z.json']);
      expect(out.path).toBe(join(f.dir, 'gl-census-20261205T101112Z.json'));
      const file = JSON.parse(readFileSync(out.path!, 'utf8'));
      expect(file).toMatchObject({ kind: 'gl-census', scenario: 'town-40fps', params: ['objbatch=0'], frames: 4 });
      expect(file.result.frames).toBe(3);
      expect(out.file?.result.extensionsWrapped).toEqual(['WEBGL_multi_draw']);
      expect(f.order).toEqual(['close', 'closeOwnPages']);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  it('a page with no acgl2 executor writes its file but exits 4 (every call lands in frame, so the objects bucket says nothing: not a usable census)', async () => {
    const noExec = await makeWorld({ noAcgl2: true }).run(3);
    expect(noExec.attribution.executor).toBe(false);
    const f = await fixture({ evaluate: async (js: string) => (js.includes('UNMASKED') ? RENDERER : noExec) });
    try {
      const out = await runCensus(opts(f.dir), f.deps);
      expect(out.exitCode).toBe(EXIT_NO_ATTRIBUTION);
      expect(readdirSync(f.dir)).toHaveLength(1); // the file stays on disk for inspection
      expect(f.logs.join('\n')).toMatch(/no acgl2 executor on the page/);
      expect(f.order).toEqual(['close', 'closeOwnPages']);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  it('a teleport that never lands, and a pin that does not hold, exit 3 with no file and still clean up in order', async () => {
    for (const goto of [async () => ({ arrived: false, report: null }), async () => ({ arrived: true, report: { held: false, checks: [{ pin: 'x', want: 1, got: 2, ok: false }] } })] as unknown as CensusDeps['goto'][]) {
      const f = await fixture({ goto });
      try {
        const out = await runCensus(opts(f.dir), f.deps);
        expect(out.exitCode).toBe(EXIT_REFUSED);
        expect(out.file).toBeNull(); expect(out.path).toBeNull();
        expect(readdirSync(f.dir)).toEqual([]);
        expect(f.order).toEqual(['close', 'closeOwnPages']);
      } finally { rmSync(f.dir, { recursive: true, force: true }); }
    }
  });

  it('a census that throws in the page rejects, writes no file, and still closes the session then the pages', async () => {
    const f = await fixture({ evaluate: async (js) => { if (js.includes('UNMASKED')) return RENDERER; throw new Error('page gone'); } });
    try {
      await expect(runCensus(opts(f.dir), f.deps)).rejects.toThrow('page gone');
      expect(readdirSync(f.dir)).toEqual([]);
      expect(f.order).toEqual(['close', 'closeOwnPages']);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  it('a preflight skip (10) or error (2) from runLive yields that exit code, no file, and never opens a session', async () => {
    for (const code of [10, 2]) {
      const f = await fixture({ runLive: async () => code });
      try {
        const out = await runCensus(opts(f.dir), f.deps);
        expect(out).toEqual({ file: null, path: null, exitCode: code });
        expect(f.order).toEqual([]);
        expect(existsSync(join(f.dir, 'gl-census-20261205T101112Z.json'))).toBe(false);
      } finally { rmSync(f.dir, { recursive: true, force: true }); }
    }
  });

  it('a runLive that reports a failure code after the body succeeded yields no file in the outcome', async () => {
    const f = await fixture({ runLive: async (fn) => { await fn({} as never); return 2; } });
    try {
      const out = await runCensus(opts(f.dir), f.deps);
      expect(out).toEqual({ file: null, path: null, exitCode: 2 });
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });

  it('an unknown scenario exits 64 before the lock is taken', async () => {
    const f = await fixture({ loadScenario: () => { throw new Error('no such scenario'); } });
    try {
      const out = await runCensus(opts(f.dir), f.deps);
      expect(out.exitCode).toBe(EXIT_USAGE);
      expect(f.lived()).toBe(0);
    } finally { rmSync(f.dir, { recursive: true, force: true }); }
  });
});
