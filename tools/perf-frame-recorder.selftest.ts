/**
 * Self-test for tools/lib/perf-frame-recorder.ts: the page task runs in a node:vm context against a fake page (fake scene,
 * renderer and FramePhaseTimer). No browser.
 * Usage: npx tsx tools/perf-frame-recorder.selftest.ts   (exit 1 on a failed check)
 */
import { runInNewContext } from 'node:vm';
import { FRAME_PHASES, ROUTINE_PHASES } from '../packages/renderer/src/telemetry/MainThreadCost.ts';
import { AP_SPAN_NAMES } from '../packages/renderer/src/dreamweave/autoplay/apSpans.ts';
import { ACGL2_KEY, AP_COST_KEYS, COST_KEYS, CONTEXT_KEYS, EXTRA_COST_KEYS, ROUTINE_COST_KEYS, costOf, gpuPassSummary, gpuSummary, meanCost, installFrameRecorderTask, readFrameRecorderTask, resetFrameRecorderTask, uninstallFrameRecorderTask, type FrameRecorderOptions, type FrameRecording } from './lib/perf-frame-recorder.ts';

let fail = 0;
const eq = (name: string, got: unknown, want: unknown): void => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w) { fail++; console.error(`FAIL ${name}\n  got  ${g}\n  want ${w}`); } else console.log(`ok   ${name}`);
};

/** A fake WebGL2 context with EXT_disjoint_timer_query_webgl2: each query's result is `gpuNs[queryIndex]` (a number of ns) once `ready`; `disjoint` flips GPU_DISJOINT_EXT. */
function fakeGl(o: { gpuNs: number[]; ready?: (id: number) => boolean; disjoint?: () => boolean; beginThrows?: boolean; endThrows?: boolean; ts?: () => number; stampThrows?: boolean }) {
  const calls: string[] = [];
  let made = 0;
  const deleted: number[] = [];
  const live = new Set<number>();
  const gl = {
    QUERY_RESULT_AVAILABLE: 1, QUERY_RESULT: 2, deleted, calls,
    flush: () => { calls.push('flush'); },
    createQuery: () => { const q = { id: made++, ts: undefined as number | undefined }; live.add(q.id); return q; },
    live,
    getQuery: (target: number, what: number) => (o.ts && target === 4 && what === 5 ? 64 : 0),
    queryCounterEXT: (q: { ts?: number }) => { if (o.stampThrows) throw new Error('queryCounterEXT failed'); q.ts = o.ts?.(); },
    beginQuery: () => { if (o.beginThrows) throw new Error('beginQuery failed'); calls.push('begin'); },
    endQuery: () => { if (o.endThrows) throw new Error('endQuery failed'); calls.push('end'); },
    deleteQuery: (q: { id: number }) => { deleted.push(q.id); live.delete(q.id); },
    getParameter: (p: number) => (p === 77 ? (o.disjoint?.() ?? false) : null),
    getQueryParameter: (q: { id: number; ts?: number }, what: number) => (what === 1 ? (o.ready?.(q.id) ?? true) : (q.ts !== undefined ? q.ts : o.gpuNs[q.id])),
    getExtension: (n: string) => (n === 'EXT_disjoint_timer_query_webgl2' ? (o.ts ? { TIME_ELAPSED_EXT: 3, GPU_DISJOINT_EXT: 77, TIMESTAMP_EXT: 4, QUERY_COUNTER_BITS_EXT: 5, queryCounterEXT: gl.queryCounterEXT } : { TIME_ELAPSED_EXT: 3, GPU_DISJOINT_EXT: 77 }) : null),
  };
  return gl;
}

function fakePage(opts: { enabled?: boolean; noRenderer?: boolean; gl?: ReturnType<typeof fakeGl> | null; renders?: number; phase0?: boolean } = {}) {
  let clock = 0;
  const scene = { updateMatrixWorld() { clock += 2; } };           // own method on the instance
  class Renderer {
    info = { render: { calls: 123, triangles: 4567 } };
    render(s: typeof scene) { clock += 1; s.updateMatrixWorld(); clock += 3; }
    getContext() { return opts.gl ?? { getExtension: () => null }; }
  }
  const renderer = new Renderer();                                    // render lives on the prototype: install must not leave an own property
  // phase0: the page of an auto-play build: the timer carries routineMs (reset at begin) and `__ac.apSpans` hands out per-frame sums (read and reset).
  class Timer { enabled = true; frames = 0; frameMs = new Float64Array(FRAME_PHASES.length); routineMs = opts.phase0 ? new Float64Array(ROUTINE_PHASES.length) : undefined; begin() { this.frames++; this.frameMs.fill(0); this.routineMs?.fill(0); } }
  const fp = new Timer(); fp.enabled = opts.enabled ?? true;
  const rafs: Array<(t: number) => void> = [];
  const win: Record<string, unknown> = {
    __ac: { framePhases: fp, sceneManager: { scene, renderer: opts.noRenderer ? null : renderer, render() { for (let i = 0; i < (opts.renders ?? 1); i++) renderer.render(scene); } }, degradeLod: { controller: { degMul: 0.75 } },
      serverObjectManager: { getAllObjects: () => new Map([[1, 1], [2, 2], [3, 3]]) }, contentSize: { objects: 9 } },
  };
  const apSums = AP_SPAN_NAMES.map(() => 0);
  if (opts.phase0) (win.__ac as Record<string, unknown>).apSpans = { takeFrame() { const out = [...apSums]; apSums.fill(0); return out; } };
  const ctx = { window: win, performance: { now: () => clock }, requestAnimationFrame: (f: (t: number) => void) => { rafs.push(f); return rafs.length; }, Object, Math, Float64Array };
  const run = (js: string): unknown => runInNewContext(js, ctx);
  const frame = (): void => { fp.begin(); fp.frameMs[FRAME_PHASES.indexOf('anim')] = 5; (win.__ac as { sceneManager: { render(): void } }).sceneManager.render(); fp.frameMs[FRAME_PHASES.indexOf('render')] = 6; clock += 10; const f = rafs.shift(); if (f) f(clock); };
  return { scene, renderer, fp, win, run, frame, apSums, tick: (): void => { clock += 1; } };
}

const p = fakePage();
const origScene = p.scene.updateMatrixWorld, origBegin = Object.getOwnPropertyDescriptor(p.fp, 'begin');
eq('before install: render is not an own property of the renderer', Object.prototype.hasOwnProperty.call(p.renderer, 'render'), false);
eq('install returns true', p.run(installFrameRecorderTask()), true);
eq('second install is a no-op', p.run(installFrameRecorderTask()), false);
eq('install wrapped scene.updateMatrixWorld', p.scene.updateMatrixWorld !== origScene, true);
eq('install wrapped renderer.render as an own property', Object.prototype.hasOwnProperty.call(p.renderer, 'render'), true);
p.run(`window.__ac.framePhases.begin()`);          // first begin only starts the recording
for (let i = 0; i < 4; i++) p.frame();
const rec = p.run(readFrameRecorderTask()) as FrameRecording;
eq('recorded frames (last begin is still open)', rec.frames.length, 4);
eq('render.matrix = time inside updateMatrixWorld during render', rec.frames[1].cost['render.matrix'], 2);
eq('render.submit = render minus matrix', rec.frames[1].cost['render.submit'], 4);
eq('phase ms are copied (anim)', rec.frames[1].cost.anim, 5);
eq('cost keys are a subset of the declared ms keys', rec.frames.every((f) => Object.keys(f.cost).every((k) => COST_KEYS.includes(k))), true);
eq('every declared phase is a cost key', FRAME_PHASES.every((ph) => ph in rec.frames[1].cost), true);
eq('context holds the counts', rec.frames[1].context, { drawCalls: 123, drawCallsTotal: 123, triangles: 4567, degMul: 0.75 });
eq('no GPU timer extension: gpuMs is ABSENT from every frame (never 0), gpuTimer false', [rec.frames.some((f) => 'gpuMs' in f.cost), rec.context.gpuTimer, meanCost(rec.frames, 'gpuMs'), gpuSummary(rec.frames)], [false, false, null, { ms: null, measured: 0, frames: 4 }]);
eq('no context key leaks into cost', rec.frames.every((f) => CONTEXT_KEYS.every((k) => !(k in f.cost))), true);
eq('no cost key leaks into context', rec.frames.every((f) => Object.keys(f.context).every((k) => (CONTEXT_KEYS as readonly string[]).includes(k))), true);
eq('session context (gpuTimer, gpuPassTimer, server objects, contentSize)', rec.context, { gpuTimer: false, gpuPassTimer: false, gpuPassWhy: 'no per-pass timer on this page', flushAtBegin: false, flushAfterShadow: false, serverObjects: 3, contentSize: { objects: 9 } });
eq('costOf accepts a recorded frame (every cost key but the unmeasured gpuMs)', Object.keys(costOf(rec.frames[0])).length, COST_KEYS.length - 1);
let threw = '';
try { costOf({ cost: { drawCalls: 123 }, context: {} }); } catch (e) { threw = (e as Error).message; }
eq('costOf refuses a count placed under cost', /not a ms key/.test(threw), true);
eq('reset drops frames but keeps recording', [p.run(resetFrameRecorderTask()), (p.run(readFrameRecorderTask()) as FrameRecording).frames.length], [true, 0]);
eq('uninstall returns true', p.run(uninstallFrameRecorderTask()), true);
eq('uninstall restored scene.updateMatrixWorld (same function)', p.scene.updateMatrixWorld, origScene);
eq('uninstall removed the own render property (prototype method back)', Object.prototype.hasOwnProperty.call(p.renderer, 'render'), false);
eq('uninstall restored FramePhaseTimer.begin (no own property left)', [Object.prototype.hasOwnProperty.call(p.fp, 'begin'), origBegin === undefined], [false, true]);
eq('recorder handle removed', p.run('window.__perfRec === undefined'), true);
eq('uninstall twice is a no-op', p.run(uninstallFrameRecorderTask()), false);
// F2: a disabled FramePhaseTimer would record silent zeros: install throws and wraps nothing.
{
  const d = fakePage({ enabled: false }); const orig = d.scene.updateMatrixWorld; let msg = '';
  try { d.run(installFrameRecorderTask()); } catch (e) { msg = (e as Error).message; }
  eq('disabled FramePhaseTimer: install throws naming ?diag=1', /\?diag=1/.test(msg), true);
  eq('disabled FramePhaseTimer: nothing wrapped, no handle', [d.scene.updateMatrixWorld === orig, Object.prototype.hasOwnProperty.call(d.renderer, 'render'), d.run('window.__perfRec === undefined')], [true, false, true]);
}
// F7: a missing renderer fails up front; a failure part-way through wrapping unwinds what was wrapped.
{
  const d = fakePage({ noRenderer: true }); const orig = d.scene.updateMatrixWorld; let msg = '';
  try { d.run(installFrameRecorderTask()); } catch (e) { msg = (e as Error).message; }
  eq('no renderer: install throws, leaves no wrapper', [/renderer/.test(msg), d.scene.updateMatrixWorld === orig, d.run('window.__perfRec === undefined')], [true, true, true]);
  const u = fakePage(); const origU = u.scene.updateMatrixWorld;
  Object.defineProperty(u.renderer, 'render', { value: u.renderer.render, writable: false, configurable: true }); // wrapping render throws in strict mode
  let threw = false;
  try { u.run('"use strict";' + installFrameRecorderTask()); } catch { threw = true; }
  eq('wrapping fails part-way: scene wrapper unwound, no handle', [threw, u.scene.updateMatrixWorld === origU, u.run('window.__perfRec === undefined')], [true, true, true]);
}
// drawCallsTotal with three's real counter semantics: render() resets info.render at its START only while info.autoReset is on; the gfx pipeline's post passes and the indoor
// view's passes run with it off, so the counter is cumulative across their calls and the frame total must sum INCREMENTS, not reads.
{
  type Draws = { draws: number; updateMatrixWorld(): void; after?: () => void };
  const dr = (n: number): Draws => ({ draws: n, updateMatrixWorld() { /* no matrices in the fake */ } });
  type Three = { info: { autoReset: boolean; render: { calls: number; triangles: number }; reset(): void }; render(s: Draws): void };
  const mk = (script: (r: Three) => void) => {
    class ThreeLike {
      info = { autoReset: true, render: { calls: 0, triangles: 0 }, reset() { this.render.calls = 0; this.render.triangles = 0; } };
      render(s: Draws) { s.updateMatrixWorld(); if (this.info.autoReset) this.info.reset(); this.info.render.calls += s.draws; if (s.after) s.after(); }
      getContext() { return { getExtension: () => null }; }
    }
    const renderer = new ThreeLike();
    let clock = 0;
    const scene = { updateMatrixWorld() { clock += 1; } };
    class Timer { enabled = true; frameMs = new Float64Array(FRAME_PHASES.length); begin() { this.frameMs.fill(0); } }
    const fp = new Timer();
    const win: Record<string, unknown> = { __ac: { framePhases: fp, sceneManager: { scene, renderer, render() { script(renderer); } }, degradeLod: { controller: { degMul: 1 } } } };
    const ctx = { window: win, performance: { now: () => clock }, requestAnimationFrame: () => 1, Object, Math, Float64Array };
    const run = (js: string): unknown => runInNewContext(js, ctx);
    run(installFrameRecorderTask()); run('window.__ac.framePhases.begin()');
    for (let i = 0; i < 3; i++) { (win.__ac as { sceneManager: { render(): void } }).sceneManager.render(); run('window.__ac.framePhases.begin()'); }
    return (run(readFrameRecorderTask()) as FrameRecording).frames;
  };
  // The Enhanced pipeline's frame (GfxPipeline.renderFrame): the world draws 500 with autoReset on, then autoReset goes off for the depth resolve, two passes and the composite;
  // at the end the world's snapshot is written back and autoReset restored. True draws: 500 + 1 + 3 + 3 + 1 = 508. The reads are 500, 501, 504, 507, 508.
  const pipeline = (r: Three): void => {
    r.render(dr(500)); r.info.autoReset = false; r.render(dr(1)); r.render(dr(3)); r.render(dr(3)); r.render(dr(1));
    r.info.render.calls = 500; r.info.autoReset = true;
  };
  const f1 = mk(pipeline);
  eq('pipeline frame (autoReset off for the passes): drawCallsTotal is the TRUE 508, not the sum of the cumulative reads (2520)', f1.slice(1).map((f) => f.context.drawCallsTotal), [508, 508]);
  // The indoor view's frame (IndoorView): reset once, autoReset off, three render calls of 100 / 50 / 25: reads 100, 150, 175; true 175.
  const f2 = mk((r) => { r.info.reset(); r.info.autoReset = false; r.render(dr(100)); r.render(dr(50)); r.render(dr(25)); r.info.autoReset = true; });
  eq('indoor multi-group frame: drawCallsTotal 175 (not 425), drawCalls (the last read) is the same 175', [f2[1].context.drawCallsTotal, f2[1].context.drawCalls], [175, 175]);
  // autoReset on for every call (Classic): each call's read is its own count, so the sum is the sum of the reads.
  const f3 = mk((r) => { r.render(dr(40)); r.render(dr(7)); });
  eq('autoReset on for every call: the sum of the reads, 47, drawCalls the last call 7', [f3[1].context.drawCallsTotal, f3[1].context.drawCalls], [47, 7]);
  // R4-3 (b): a probe-style rewind (water/skyCapture.ts, haze/probe.ts): the capture renders with autoReset off, then writes info.render back AFTER its render calls returned. The next call's
  // start value must be re-read (calls0), not remembered from the previous call: 10 (autoReset on), 4 more (off, reads 10 -> 14), rewind the counter to 1, 3 more (reads 1 -> 4) = 17.
  const f4 = mk((r) => { r.render(dr(10)); r.info.autoReset = false; r.render(dr(4)); r.info.render.calls = 1; r.render(dr(3)); r.info.autoReset = true; });
  eq('counter rewound between calls: drawCallsTotal 10 + 4 + 3 = 17 (a calls0 remembered from the first read would give 19; the last read is 4)', [f4[1].context.drawCallsTotal, f4[1].context.drawCalls], [17, 4]);
  // R4-3 (a): a render call nested inside another with autoReset ON (no call site does this today; the shadow carrier calls shadowMap.render, not renderer.render). The inner call resets the
  // counter, so the outer call's own draws are gone from it, and only the OUTERMOST call's end read is used: 6, not the 16 GL draws. A KNOWN under-count, pinned so a call site that starts
  // doing this fails here instead of quietly shrinking the number; the inner call's own 6 must not be added a second time either (7 + 6 = 13 would be a double count).
  const f5 = mk((r) => { r.render({ draws: 10, updateMatrixWorld() { /* none */ }, after: () => r.render(dr(6)) }); });
  eq('nested render with autoReset on: only the outermost call counts, and it reads what the inner reset left (6): a known under-count', [f5[1].context.drawCallsTotal, f5[1].context.drawCalls], [6, 6]);
  // a nested render with autoReset OFF (the passes inside a pipeline frame): the outer delta covers the inner draws, so nothing is lost: 500, then outer 2 + nested 3 = 505.
  const f6 = mk((r) => { r.render(dr(500)); r.info.autoReset = false; r.render({ draws: 2, updateMatrixWorld() { /* none */ }, after: () => r.render(dr(3)) }); r.info.render.calls = 500; r.info.autoReset = true; });
  eq('nested render with autoReset off: the outer delta includes the inner draws, 500 + 2 + 3 = 505', f6[1].context.drawCallsTotal, 505);
  // a renderer with no autoReset flag at all counts as autoReset on: the fakePage block above (info is only {render}) pins that, 123 + 123 = 246.
}
// gpuMs: measured frames carry it, an unlanded or disjoint result does not (never 0); drawCallsTotal sums every render call of the frame.
{
  let landed = true;
  const g = fakeGl({ gpuNs: [2_000_000, 4_000_000, 6_000_000, 8_000_000, 10_000_000, 12_000_000], ready: () => landed });
  const d = fakePage({ gl: g, renders: 2 });
  d.run(installFrameRecorderTask());
  d.run(`window.__ac.framePhases.begin()`);
  for (let i = 0; i < 4; i++) d.frame();
  const r = d.run(readFrameRecorderTask()) as FrameRecording;
  // frame 0 ran no render (the recording starts at the first begin), so it carries no query and no gpuMs: absent, not 0 (JSON null = undefined here)
eq('GPU timer present and landed: frames carry gpuMs in ms (ns / 1e6), never 0; the frame with no render has none', r.frames.map((f) => f.cost.gpuMs ?? null), [null, 2, 4, 6]);
  eq('gpuTimer is true', r.context.gpuTimer, true);
  eq('drawCallsTotal sums both renders of the frame; drawCalls is the last one', [r.frames[1].context.drawCalls, r.frames[1].context.drawCallsTotal], [123, 246]);
  eq('meanCost(gpuMs) is over the measured frames only', meanCost(r.frames, 'gpuMs'), 4);
  eq('gpuSummary: median, measured, frames', gpuSummary(r.frames), { ms: 4, measured: 3, frames: 4 });
  eq('costOf accepts a frame with gpuMs', costOf(r.frames[1]).gpuMs, 2);
  // results that have not landed: the frames carry no gpuMs
  landed = false;
  const late = fakePage({ gl: fakeGl({ gpuNs: [1e6, 1e6, 1e6, 1e6], ready: () => false }) });
  late.run(installFrameRecorderTask()); late.run(`window.__ac.framePhases.begin()`);
  for (let i = 0; i < 3; i++) late.frame();
  const lr = late.run(readFrameRecorderTask()) as FrameRecording;
  eq('results that never landed: gpuMs absent on every frame, never 0; the timer exists', [lr.frames.some((f) => 'gpuMs' in f.cost), lr.context.gpuTimer, gpuSummary(lr.frames).ms], [false, true, null]);
  // a disjoint GPU: unavailable, not zero
  const dis = fakePage({ gl: fakeGl({ gpuNs: [1e6, 1e6, 1e6, 1e6], disjoint: () => true }) });
  dis.run(installFrameRecorderTask()); dis.run(`window.__ac.framePhases.begin()`);
  for (let i = 0; i < 3; i++) dis.frame();
  const dr = dis.run(readFrameRecorderTask()) as FrameRecording;
  eq('a disjoint GPU: gpuMs absent, never 0', dr.frames.some((f) => 'gpuMs' in f.cost), false);
  // F7: the disjoint flag reads true ONCE (reading clears it) while a query is still in flight: that query lands later with an overlapped result and must not be reported
  let disjOnce = false; const unready = new Set<number>();
  const mid = fakePage({ gl: fakeGl({ gpuNs: [2e6, 4e6, 6e6, 8e6, 10e6], ready: (id) => !unready.has(id), disjoint: () => { const v = disjOnce; disjOnce = false; return v; } }) });
  mid.run(installFrameRecorderTask()); mid.run(`window.__ac.framePhases.begin()`);
  mid.frame(); mid.frame();            // queries 0 and 1 issued
  unready.add(1); disjOnce = true;     // the GPU goes disjoint while query 1 is still in flight
  mid.frame(); mid.frame();            // query 2 and 3 issued after the event
  unready.clear();                     // query 1 now lands with a result the event overlapped
  const mr = mid.run(readFrameRecorderTask()) as FrameRecording;
  eq('F7: a query in flight when the disjoint flag was read is never reported; queries issued after it are', mr.frames.map((f) => f.cost.gpuMs ?? null), [null, 2, null, 6, 8].slice(0, mr.frames.length));
  // F10: a query whose begin or end throws is deleted, never leaked, and its frame has no gpuMs
  for (const which of ['beginThrows', 'endThrows'] as const) {
    const gl = fakeGl({ gpuNs: [1e6, 1e6, 1e6, 1e6], [which]: true });
    const lk = fakePage({ gl }); lk.run(installFrameRecorderTask()); lk.run(`window.__ac.framePhases.begin()`);
    for (let i = 0; i < 3; i++) lk.frame();
    const kr = lk.run(readFrameRecorderTask()) as FrameRecording;
    eq(`F10: ${which}: every created query was deleted (3 renders), no frame has gpuMs`, [gl.deleted.length, kr.frames.some((f) => 'gpuMs' in f.cost)], [3, false]);
  }
  // uninstall restores sceneManager.render
  const u = fakePage({ gl: fakeGl({ gpuNs: [1e6] }) });
  const sm = (u.win.__ac as { sceneManager: { render(): void } }).sceneManager; const origRender = sm.render;
  u.run(installFrameRecorderTask());
  eq('install wrapped sceneManager.render', sm.render !== origRender, true);
  u.run(uninstallFrameRecorderTask());
  eq('uninstall restored sceneManager.render', sm.render === origRender, true);
}
// Auto-play Phase 0: the routine parts and the ap:* sums are extra cost keys, present only when the page has their sources, and the existing keys are untouched.
{
  const x = fakePage({ phase0: true });
  const sums = x.apSums;
  x.run(installFrameRecorderTask()); x.run(`window.__ac.framePhases.begin()`);
  for (let i = 0; i < 3; i++) {
    const rm = x.fp.routineMs!; rm[ROUTINE_PHASES.indexOf('plan')] = 1.5 + i; rm[ROUTINE_PHASES.indexOf('scan')] = 0.25;
    sums[AP_SPAN_NAMES.indexOf('ap:graph')] = 10 + i; sums[AP_SPAN_NAMES.indexOf('ap:route')] = 2;
    x.frame();
  }
  const xr = x.run(readFrameRecorderTask()) as FrameRecording;
  eq('phase0: every frame carries every routine and ap cost key', xr.frames.every((f) => EXTRA_COST_KEYS.every((k) => typeof f.cost[k] === 'number')), true);
  eq('phase0: the routine parts are the frame the cut closes (frame 1: plan 2.5, scan 0.25)', [xr.frames[1].cost['routine.plan'], xr.frames[1].cost['routine.scan']], [2.5, 0.25]);
  eq('phase0: the ap sums are read and reset at each cut (graph 11 on frame 1, route 2, nothing left over)', [xr.frames[1].cost['ap:graph'], xr.frames[1].cost['ap:route'], xr.frames[1].cost['ap:probe']], [11, 2, 0]);
  eq('phase0: costOf accepts the extra keys', Object.keys(costOf(xr.frames[0])).length, COST_KEYS.length - 1 + EXTRA_COST_KEYS.length);
  eq('phase0: the declared extra keys are the routine parts then the spans', [ROUTINE_COST_KEYS.length, AP_COST_KEYS.length, EXTRA_COST_KEYS.length], [ROUTINE_PHASES.length, AP_SPAN_NAMES.length, ROUTINE_PHASES.length + AP_SPAN_NAMES.length]);
  // A page without the Phase 0 sources records exactly the keys it always did.
  const plain = fakePage(); plain.run(installFrameRecorderTask()); plain.run(`window.__ac.framePhases.begin()`); plain.frame(); plain.frame();
  const pr = plain.run(readFrameRecorderTask()) as FrameRecording;
  eq('phase0: a page with no routineMs and no apSpans carries no extra key', pr.frames.every((f) => EXTRA_COST_KEYS.every((k) => !(k in f.cost))), true);
}

// acgl2: `render.acgl2` is __ac.acgl2.frameMs (its own CPU time, outside renderer.render), present only when the page has the contract; its counts ride in context, never in cost.
{
  const a = fakePage();
  (a.win.__ac as Record<string, unknown>).acgl2 = { enabled: true, frameMs: 0, stats: { draws: 0, glCalls: 0 } };
  const g2 = (a.win.__ac as { acgl2: { frameMs: number; stats: { draws: number; glCalls: number } } }).acgl2;
  a.run(installFrameRecorderTask()); a.run(`window.__ac.framePhases.begin()`);
  for (let i = 0; i < 3; i++) { g2.frameMs = 2.5 + i; g2.stats.draws = 40 + i; g2.stats.glCalls = 100 + i; a.frame(); }
  const ar = a.run(readFrameRecorderTask()) as FrameRecording;
  eq('acgl2: every frame carries render.acgl2 as the page reported it (the value at the cut)', ar.frames.slice(0, 2).map((f) => f.cost[ACGL2_KEY]), [2.5, 3.5]);
  eq('acgl2: render.acgl2 is a number on every frame and costOf accepts it', ar.frames.every((f) => typeof f.cost[ACGL2_KEY] === 'number') && Object.keys(costOf(ar.frames[0])).includes(ACGL2_KEY), true);
  eq('acgl2: the draw and GL-call counts are context (acgl2Draws, acgl2GlCalls), never cost', [typeof ar.frames[1].context.acgl2Draws, typeof ar.frames[1].context.acgl2GlCalls, 'acgl2Draws' in ar.frames[1].cost, 'acgl2GlCalls' in ar.frames[1].cost], ['number', 'number', false, false]);
  eq('acgl2: the exact values of one frame (a frame is cut at the next begin: frame 1 read 3.5 / 41 / 101)', [ar.frames[1].cost[ACGL2_KEY], ar.frames[1].context.acgl2Draws, ar.frames[1].context.acgl2GlCalls], [3.5, 41, 101]);
  eq('acgl2: the keys are declared (CONTEXT_KEYS) and meanCost averages over the frames that carry it', [(CONTEXT_KEYS as readonly string[]).includes('acgl2Draws'), (CONTEXT_KEYS as readonly string[]).includes('acgl2GlCalls'), meanCost(ar.frames, ACGL2_KEY)], [true, true, ar.frames.reduce((x, f) => x + (f.cost[ACGL2_KEY] as number), 0) / ar.frames.length]);
  const none = fakePage(); none.run(installFrameRecorderTask()); none.run(`window.__ac.framePhases.begin()`); none.frame(); none.frame();
  const nr = none.run(readFrameRecorderTask()) as FrameRecording;
  eq('acgl2: a page without __ac.acgl2 omits the key and the counts (never 0)', nr.frames.every((f) => !(ACGL2_KEY in f.cost) && !('acgl2Draws' in f.context) && !('acgl2GlCalls' in f.context)), true);
  eq('acgl2: meanCost of the absent key is null, not 0', meanCost(nr.frames, ACGL2_KEY), null);
  const bad = fakePage(); (bad.win.__ac as Record<string, unknown>).acgl2 = { enabled: true, frameMs: Number.NaN, stats: {} };
  bad.run(installFrameRecorderTask()); bad.run(`window.__ac.framePhases.begin()`); bad.frame(); bad.frame();
  eq('acgl2: a non-finite frameMs is omitted rather than recorded', (bad.run(readFrameRecorderTask()) as FrameRecording).frames.every((f) => !(ACGL2_KEY in f.cost)), true);
}

// The GPU timer: the legacy whole-sm.render query (no per-pass timer on the page), and the per-pass timer of acgl2 when the page has one. The three-era gpuSplit (TIMESTAMP stamps) was removed in U0b.
{
  type Step = { pre: number; shadow: number; gap: number; main: number };
  const mk = (o: { rec?: FrameRecorderOptions; gl: (clock: () => number) => ReturnType<typeof fakeGl>; shadow?: boolean; mainDraws?: number; internalEmptyCall?: boolean; step?: Step }) => {
    let clock = 0;
    const step = o.step ?? { pre: 1, shadow: 3, gap: 5, main: 6 };
    const gl = o.gl(() => clock * 1e6);
    const scene = { updateMatrixWorld() { /* none */ } };
    class Renderer {
      info = { render: { calls: 1, triangles: 1 } };
      shadowMap = { enabled: true, render: (lights: unknown[]): void => { if (!lights || lights.length === 0) return; this.renderBufferDirect(); this.renderBufferDirect(); clock += step.shadow; } };
      renderBufferDirect = Object.assign((): void => { /* a draw */ }, { orig: true });
      render(): void { if (o.internalEmptyCall !== false) this.shadowMap.render([]); clock += step.gap; const n = o.mainDraws ?? 3; for (let i = 0; i < n; i++) { this.renderBufferDirect(); clock += step.main / n; } if (n === 0) clock += step.main; }
      getContext() { return gl; }
    }
    const renderer = new Renderer();
    class Timer { enabled = true; frameMs = new Float64Array(FRAME_PHASES.length); begin() { this.frameMs.fill(0); } }
    const fp = new Timer();
    const smgr = { scene, renderer, render() { clock += step.pre; if (o.shadow !== false) renderer.shadowMap.render([{ name: 'dwShadow.near' }]); renderer.render(); } };
    const win: Record<string, unknown> = { __ac: { framePhases: fp, sceneManager: smgr, degradeLod: { controller: { degMul: 1 } } } };
    const ctx = { window: win, performance: { now: () => clock }, requestAnimationFrame: () => 1, Object, Math, Float64Array };
    const run = (js: string): unknown => runInNewContext(js, ctx);
    run(installFrameRecorderTask(o.rec)); run('window.__ac.framePhases.begin()');
    const frame = (): void => { smgr.render(); run('window.__ac.framePhases.begin()'); };
    return { gl, run, frame, renderer, smgr, tick: (ms: number) => { clock += ms; } };
  };
  const read = (w: { run(js: string): unknown }): FrameRecording => w.run(readFrameRecorderTask()) as FrameRecording;
  const nsArr = Array.from({ length: 400 }, () => 7e6);

  // The legacy path (no per-pass timer on the page): one whole-frame TIME_ELAPSED query per frame, gpuMs on every frame, no gpuPass.
  const wLegacy = mk({ gl: (ts) => fakeGl({ gpuNs: nsArr, ts }) });
  for (let i = 0; i < 3; i++) { wLegacy.frame(); wLegacy.tick(10); }
  const rLegacy = read(wLegacy);
  eq('legacy: every frame has the whole-frame gpuMs (7 ms), none has a gpuPass, the context says there is no per-pass timer', [rLegacy.frames.slice(1).map((f) => f.cost.gpuMs), rLegacy.frames.some((f) => 'gpuPass' in f), rLegacy.context.gpuTimer, rLegacy.context.gpuPassTimer], [[7, 7], false, true, false]);
  eq('legacy: gpuSplit is gone (no key on any frame, none in the context)', [rLegacy.frames.some((f) => 'gpuSplit' in f), 'gpuSplitTimer' in rLegacy.context], [false, false]);
  wLegacy.run(uninstallFrameRecorderTask());

  // The per-pass timer: a fake of the page handle (acgl2's `gpuPass`: enable, drain, stats) that issues one record per drawn frame, alternating passes and whole-frame.
  type PassRec = { frame: number; kind: 'passes' | 'frame'; ms: Record<string, number>; sumMs: number; frameMs: number | null };
  const passHandle = (o: { available?: boolean } = {}) => {
    let seen = 0; let on = false; let mode = ''; let cap = 0;
    const recs: PassRec[] = []; const held: PassRec[] = [];
    let hold = false;
    return {
      onFrame: (): void => {
        seen++;
        const r: PassRec = seen % 2 === 1 ? { frame: seen, kind: 'passes', ms: { opaque: 2 + seen, alpha: 1, 'post.composite': 0.5 }, sumMs: 3.5 + seen, frameMs: null } : { frame: seen, kind: 'frame', ms: {}, sumMs: 0, frameMs: 5 + seen };
        (hold ? held : recs).push(r);
      },
      release: (): void => { hold = false; recs.push(...held.splice(0)); },
      hold: (): void => { hold = true; },
      skip: (): void => { seen++; },
      info: () => ({ on, mode, cap }),
      handle: {
        enable: (want: boolean, opts?: { mode?: string; capacity?: number }): boolean => { if (o.available === false) return false; on = want; if (want) { mode = opts?.mode ?? ''; cap = opts?.capacity ?? 0; } return want; },
        drain: (): PassRec[] => recs.splice(0),
        stats: () => ({ seen, why: o.available === false ? 'no EXT_disjoint_timer_query_webgl2 on this context' : '' }),
      },
    };
  };
  const withPass = (ph: ReturnType<typeof passHandle>, frames: number, onDrawn: (i: number) => boolean = () => true) => {
    let clock = 0;
    const gl = fakeGl({ gpuNs: nsArr, ts: () => clock * 1e6 });
    class Timer { enabled = true; frameMs = new Float64Array(FRAME_PHASES.length); begin() { this.frameMs.fill(0); } }
    const renderer = { info: { render: { calls: 1, triangles: 1 } }, render(): void { clock += 1; }, getContext() { return gl; } };
    let n = 0;
    const smgr = { scene: { updateMatrixWorld() { /* none */ } }, renderer, render() { renderer.render(); n++; if (onDrawn(n)) ph.onFrame(); else ph.skip(); } };
    const win: Record<string, unknown> = { __ac: { framePhases: new Timer(), sceneManager: smgr, acgl2: { enabled: true, frameMs: 1, stats: {}, gpuPass: ph.handle } } };
    const ctx = { window: win, performance: { now: () => clock }, requestAnimationFrame: () => 1, Object, Math, Float64Array };
    const run = (js: string): unknown => runInNewContext(js, ctx);
    run(installFrameRecorderTask()); run('window.__ac.framePhases.begin()');
    for (let i = 0; i < frames; i++) { smgr.render(); run('window.__ac.framePhases.begin()'); clock += 10; }
    return { run, gl, smgr, win };
  };

  const ph1 = passHandle();
  const w2 = withPass(ph1, 5);
  eq('per-pass timer: the recorder turns it on in alternate mode with a ring', ph1.info(), { on: true, mode: 'alternate', cap: 64 });
  eq('per-pass timer: no legacy whole-frame query is issued (only one TIME_ELAPSED query can be active)', w2.gl.calls.filter((c) => c === 'begin' || c === 'beginQuery').length, 0);
  const r2 = w2.run(readFrameRecorderTask()) as FrameRecording;
  // Frame k of the recording is timer frame k (the first frame is not in the recording): 1 passes, 2 whole, 3 passes, 4 whole.
  eq('per-pass timer: odd timer frames carry gpuPass (exact ms), even ones carry gpuMs (one or the other, never both)', r2.frames.map((f) => [f.gpuPass ?? null, f.cost.gpuMs ?? null]), [
    [{ opaque: 3, alpha: 1, 'post.composite': 0.5 }, null], [null, 7], [{ opaque: 5, alpha: 1, 'post.composite': 0.5 }, null], [null, 9], [{ opaque: 7, alpha: 1, 'post.composite': 0.5 }, null],
  ]);
  eq('per-pass timer: the context says the timer ran', [r2.context.gpuTimer, r2.context.gpuPassTimer, r2.context.gpuPassWhy], [true, true, 'ok']);
  const ps = gpuPassSummary(r2.frames)!;
  eq('gpuPassSummary: median per pass over the frames that carry one, counts per pass', [ps.n, ps.frames, ps.median, ps.counts], [3, 5, { opaque: 5, alpha: 1, 'post.composite': 0.5 }, { opaque: 3, alpha: 3, 'post.composite': 3 }]);
  eq('gpuPassSummary: null (never 0) when no frame carries one', gpuPassSummary(rLegacy.frames), null);
  eq('gpuSummary still reads the whole-frame readings of the alternation', gpuSummary(r2.frames), { ms: 8, measured: 2, frames: 5 });
  eq('reset drops the frames', [w2.run(resetFrameRecorderTask()), (w2.run(readFrameRecorderTask()) as FrameRecording).frames.length], [true, 0]);
  w2.run(uninstallFrameRecorderTask());
  eq('uninstall turns the per-pass timer back off', ph1.info().on, false);

  // A frame acgl2 did not draw (frame 2 here) has neither reading, and the next frames line up again; results landing late attach to the right frames.
  const ph2 = passHandle();
  const w3 = withPass(ph2, 5, (i) => i !== 2);
  eq('per-pass timer: a frame acgl2 did not draw has no reading, and the others keep theirs', (w3.run(readFrameRecorderTask()) as FrameRecording).frames.map((f) => (f.gpuPass ? 'pass' : f.cost.gpuMs !== undefined ? 'whole' : 'none')), ['pass', 'none', 'pass', 'whole', 'pass']);
  const ph3 = passHandle();
  ph3.hold();
  const w4 = withPass(ph3, 4);
  eq('per-pass timer: results that have not landed leave the frames unmeasured', (w4.run(readFrameRecorderTask()) as FrameRecording).frames.some((f) => 'gpuPass' in f || 'gpuMs' in f.cost), false);
  ph3.release();
  eq('...and once they land the frames carry them', (w4.run(readFrameRecorderTask()) as FrameRecording).frames.every((f) => 'gpuPass' in f || typeof f.cost.gpuMs === 'number'), true);

  // The timer is unavailable (no extension): the recorder falls back to the legacy whole-frame query, and says so.
  const ph4 = passHandle({ available: false });
  const w5 = withPass(ph4, 3);
  const r5 = w5.run(readFrameRecorderTask()) as FrameRecording;
  eq('per-pass timer unavailable: the legacy query is used (gpuMs on every frame), the context names why', [r5.frames.every((f) => typeof f.cost.gpuMs === 'number'), r5.context.gpuPassTimer, r5.context.gpuPassWhy], [true, false, 'no EXT_disjoint_timer_query_webgl2 on this context']);

  // Flush options: off by default; flushAtBegin flushes right after the query begins; flushAfterShadow after every REAL shadow call (also without timestamp support).
  {
  const run3 = (rec: FrameRecorderOptions | undefined, withTs: boolean) => {
    const w = mk({ rec, gl: (ts) => fakeGl({ gpuNs: Array.from({ length: 400 }, () => 7e6), ...(withTs ? { ts } : {}) }) });
    for (let i = 0; i < 2; i++) { w.frame(); w.tick(10); }
    return { calls: w.gl.calls, ctx: (w.run(readFrameRecorderTask()) as FrameRecording).context };
  };
  const off = run3(undefined, true);
  eq('flush options default off: no flush at all, and the context says so', [off.calls.includes('flush'), off.ctx.flushAtBegin, off.ctx.flushAfterShadow], [false, false, false]);
  const atBegin = run3({ flushAtBegin: true }, true);
  eq('flushAtBegin: one flush per frame, straight after the begin (begin, flush, ... end)', [atBegin.calls.filter((c) => c === 'flush').length, atBegin.calls.slice(0, 3), atBegin.ctx.flushAtBegin, atBegin.ctx.flushAfterShadow], [2, ['begin', 'flush', 'end'], true, false]);
  const afterSh = run3({ flushAfterShadow: true }, true);
  eq('flushAfterShadow: one flush per real shadow call (the carrier\'s empty-light call is not one), inside the query', [afterSh.calls.filter((c) => c === 'flush').length, afterSh.calls.slice(0, 3), afterSh.ctx.flushAfterShadow], [2, ['begin', 'flush', 'end'], true]);
  const noTs = run3({ flushAfterShadow: true }, false);
  eq('flushAfterShadow works without timestamp support (the wrapper does not need the stamps)', noTs.calls.filter((c) => c === 'flush').length, 2);
  const both = run3({ flushAtBegin: true, flushAfterShadow: true }, true);
  eq('both options: 2 flushes per frame', both.calls.filter((c) => c === 'flush').length, 4);
}
}
if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
console.log('all checks passed');
