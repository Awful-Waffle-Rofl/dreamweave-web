/**
 * perf-trace (tools/perf-trace.ts, tools/lib/perf-trace-lib.ts) and the trace summarizer (tools/perf-trace-summary.ts, tools/lib/trace-summary.ts).
 *
 * The data: tests/fixtures/trace/chromium-raf-webgl.trace.json.gz is a REAL Chromium trace (HeadlessChrome 148, recorded with the categories perf-trace records, by the page in
 * tools/lib/trace-fixture-lib.ts; its meta.json says how), not a hand-written one, per CLAUDE.md "Test data for code that reads what a toolchain or runtime produces". What the tests
 * may assume about it is what that page does by construction: a rAF loop with about 2 ms of work per frame plus 20 gl.clearColor / gl.clear pairs, and 30 ms more on every 10th frame.
 * Counts and times in the trace are never pinned: they are recomputed from the raw events here, by a scan that shares no code with the summarizer, and compared.
 *
 * Where a test needs a trace the real one does not contain (a dropped frame, one late frame, a trace with no GPU process), it changes ONE value of the real events (a timestamp, a
 * state string, the metadata) and says so; the shapes are still Chrome's own.
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { afterAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { applyPinsJs, loadScenario, parseScenario, scenarioTierRows, type PerfScenario } from '../tools/lib/perf-scenario.ts';
import { TIER_ROWS } from '../packages/renderer/src/dreamweave/gfx/qualityTiers.ts';
import { GFX_PRESET_ORDER } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import {
  BUCKETS, FRAME_EVENT, THREE_METHOD_NAMES, classifyCallFrame, formatSummaryMd, identify, parseTraceBuffer, readTraceFile, summarizeTrace, unionIntervals, overlapUs, selfTimes,
  type TraceEvent, type TraceSummary,
} from '../tools/lib/trace-summary.ts';
import {
  TRACE_BUFFER_KB, TRACE_BUFFER_REPORT_MS, TRACE_CATEGORIES, TraceRefusal, formatTraceRun, parseTraceArgs, runTrace, startTrace, stopTraceToFile, traceProblem, tracingOverhead, windowMetrics, withPreset,
  type Conditions, type Environment, type TraceCdp, type TraceDeps, type TraceOptions, type TraceSession,
} from '../tools/lib/perf-trace-lib.ts';
import { main as summaryMain, parseSummaryArgs } from '../tools/perf-trace-summary.ts';
import { REDACTED, leakProblems, redactDeep, redactText } from '../tools/lib/trace-redact.ts';
import { sliceEvents } from '../tools/lib/trace-fixture-lib.ts';
import { isWebGlApiName } from '../tools/lib/webgl-api-names.ts';
import { FIXTURE_NAME, HITCH_EVERY } from '../tools/lib/trace-fixture-lib.ts';
import type { RecordedFrame } from '../tools/lib/perf-frame-recorder.ts';
import type { PreflightResult } from '../tools/lib/perf-preflight.ts';

const FIXTURE = join(__dirname, 'fixtures', 'trace', `${FIXTURE_NAME}.trace.json.gz`);
const dirs: string[] = [];
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'perf-trace-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const real = (): TraceEvent[] => readTraceFile(FIXTURE);
const clone = (ev: TraceEvent[]): TraceEvent[] => JSON.parse(JSON.stringify(ev)) as TraceEvent[];

// ---------------------------------------------------------------------------------------------------------------------
describe('the fixture is a real, non-trivial trace', () => {
  it('exists, is gzip, and has every process and thread the analysis needs', () => {
    expect(existsSync(FIXTURE)).toBe(true);
    const raw = readFileSync(FIXTURE);
    expect(raw[0]).toBe(0x1f); expect(raw[1]).toBe(0x8b);
    const meta = JSON.parse(readFileSync(FIXTURE.replace('.trace.json.gz', '.meta.json'), 'utf8')) as { browser: string; keptEvents: number };
    expect(meta.browser).toMatch(/Chrome\/\d+/);
    expect(real().length).toBe(meta.keptEvents);
  });

  it('is not trivial: late frames, ok frames and a spread of rAF times all exist (a flat fixture would pass any detector)', () => {
    const s = summarizeTrace(real());
    expect(s.frames.count).toBeGreaterThan(60);
    expect(s.presentation.late).toBeGreaterThanOrEqual(3);
    expect(s.frameRows.filter((r) => r.status === 'ok').length).toBeGreaterThan(40);
    const raf = s.frameRows.map((r) => r.rafMs);
    expect(Math.max(...raf)).toBeGreaterThan(5 * Math.min(...raf));
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('reading: gzip, array, {traceEvents}, a cut-off array', () => {
  const ev = real();
  it('parses the gzip file and the same events as plain JSON in each container Chrome writes', () => {
    expect(readTraceFile(FIXTURE).length).toBe(ev.length);
    const plain = Buffer.from(JSON.stringify(ev));
    expect(parseTraceBuffer(plain).length).toBe(ev.length);
    expect(parseTraceBuffer(Buffer.from(JSON.stringify({ traceEvents: ev, metadata: {} }))).length).toBe(ev.length);
    expect(parseTraceBuffer(gzipSync(plain)).length).toBe(ev.length);
    // The JSON array format a trace writer leaves unterminated: no closing bracket, and a trailing comma.
    const cut = `${JSON.stringify(ev.slice(0, 50)).slice(0, -1)},`;
    expect(parseTraceBuffer(Buffer.from(cut)).length).toBe(50);
  });
  it('refuses what is not a trace', () => {
    expect(() => parseTraceBuffer(Buffer.from('not json'))).toThrow(/not JSON/);
    expect(() => parseTraceBuffer(Buffer.from('{"a":1}'))).toThrow(/no event array/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('thread identification', () => {
  const ev = real();
  const procs = new Map<number, string>(); const threads = new Map<string, string>();
  for (const e of ev) if (e.ph === 'M') { const n = (e.args as { name: string }).name; if (e.name === 'process_name') procs.set(e.pid, n); if (e.name === 'thread_name') threads.set(`${e.pid}:${e.tid}`, n); }
  it('finds the renderer main, its compositor, the GPU process main, viz and browser main threads in the right processes', () => {
    const t = identify(ev);
    expect(t.problems).toEqual([]);
    expect(t.rendererMain?.name).toBe('CrRendererMain'); expect(procs.get(t.rendererMain!.pid)).toBe('Renderer');
    expect(t.rendererCompositor?.name).toBe('Compositor'); expect(t.rendererCompositor?.pid).toBe(t.rendererMain!.pid);
    expect(t.gpuMain?.name).toBe('CrGpuMain'); expect(procs.get(t.gpuMain!.pid)).toBe('GPU Process');
    expect(t.viz?.name).toBe('VizCompositorThread'); expect(t.viz?.pid).toBe(t.gpuMain!.pid);
    expect(t.browserMain?.name).toBe('CrBrowserMain'); expect(procs.get(t.browserMain!.pid)).toBe('Browser');
  });
  it('picks the renderer that fired the animation frames when there are two', () => {
    const copy = clone(ev);
    const main = identify(ev).rendererMain!;
    // A second renderer process with a main thread and no frames; its pid is new.
    copy.push({ ph: 'M', name: 'process_name', pid: 999001, tid: 0, ts: 0, args: { name: 'Renderer' } }, { ph: 'M', name: 'thread_name', pid: 999001, tid: 999001, ts: 0, args: { name: 'CrRendererMain' } });
    expect(identify(copy).rendererMain?.pid).toBe(main.pid);
  });
  it('says what is missing instead of guessing, and the CLI exits 3', async () => {
    const noGpu = clone(ev).filter((e) => !(e.ph === 'M' && e.name === 'thread_name' && (e.args as { name: string }).name === 'CrGpuMain'));
    const s = summarizeTrace(noGpu);
    expect(s.problems.join(' ')).toMatch(/CrGpuMain/);
    expect(s.gpu.main).toBeNull();
    const dir = tmp(); const f = join(dir, 'nogpu.json');
    (await import('node:fs')).writeFileSync(f, JSON.stringify(noGpu));
    expect(traceProblem(f)).toMatch(/lacks what the analysis needs/);
    expect(traceProblem(FIXTURE)).toBeNull();
    expect(await summaryMain([f, '--out', join(dir, 'o')])).toBe(3);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('frame delimiting', () => {
  const ev = real();
  const s = summarizeTrace(ev);
  const main = identify(ev).rendererMain!;
  const raf = ev.filter((e) => e.ph === 'X' && e.name === FRAME_EVENT && e.pid === main.pid && e.tid === main.tid).sort((a, b) => a.ts - b.ts);
  it('has one frame per FireAnimationFrame on the renderer main thread, in order, windows tiling the span', () => {
    expect(s.frames.count).toBe(raf.length);
    expect(s.frameRows.map((r) => r.rafMs)).toEqual(raf.map((e) => (e.dur as number) / 1000));
    for (let i = 1; i < s.frameRows.length; i++) {
      expect(s.frameRows[i].startUs).toBeGreaterThan(s.frameRows[i - 1].startUs);
      expect(s.frameRows[i - 1].startUs + s.frameRows[i - 1].windowMs * 1000).toBeCloseTo(s.frameRows[i].startUs, 3);
    }
    // The window starts at the top-level task holding the callback, never after the callback itself.
    s.frameRows.forEach((r, i) => expect(r.startUs).toBeLessThanOrEqual(raf[i].ts));
  });
  it('reads the cadence the page was built with: a hitch frame every 10th rAF, main thread busy through it', () => {
    const hitch = s.frameRows.filter((r) => r.rafMs > 25);
    const normal = s.frameRows.filter((r) => r.rafMs < 10);
    expect(hitch.length).toBeGreaterThanOrEqual(Math.floor(s.frames.count / HITCH_EVERY) - 1);
    expect(normal.length).toBeGreaterThan(s.frames.count / 2);
    for (const r of hitch) expect(r.mainBusyMs).toBeGreaterThanOrEqual(r.rafMs - 1e-6);
    expect(s.frames.effectiveFps).toBeGreaterThan(50); expect(s.frames.effectiveFps).toBeLessThan(70);
    expect(s.frames.refreshMs).toBeGreaterThan(15); expect(s.frames.refreshMs).toBeLessThan(18);
  });
  it('says no frames, with the reason, when the page never animated', () => {
    const none = summarizeTrace(ev.filter((e) => e.name !== FRAME_EVENT));
    expect(none.frames.count).toBe(0);
    expect(none.problems.join(' ')).toMatch(/no FireAnimationFrame/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('bucket attribution', () => {
  const s = summarizeTrace(real());
  it('puts the page\'s own spin in our code, the gl.* calls in the WebGL bucket, and the buckets add up to the sampled time', () => {
    const spin = s.functions.find((f) => f.name === 'spin');
    expect(spin).toBeDefined();
    expect(spin!.bucket).toBe('ours');
    expect(s.functions[0].name === 'spin' || s.functions[0].bucket === 'nativeApi').toBe(true);
    const gl = s.functions.filter((f) => f.bucket === 'webgl').map((f) => f.name);
    expect(gl.length).toBeGreaterThan(0);
    for (const n of gl) expect(['clear', 'clearColor']).toContain(n);
    const sum = s.buckets.reduce((a, b) => a + b.msPerFrame, 0);
    expect(sum).toBeCloseTo(s.jsSampledMsPerFrame as number, 6);
    expect(s.buckets.find((b) => b.bucket === 'program')!.msPerFrame).toBeGreaterThan(0);
  });
  it('agrees with an independent measure of the same time: sampled JS in a frame is about the callback\'s own duration on the hitch frames', () => {
    const hitch = s.frameRows.filter((r) => r.profiled && r.rafMs > 25);
    expect(hitch.length).toBeGreaterThan(2);
    for (const r of hitch) {
      const js = Object.values(r.jsMs).reduce((a, b) => a + b, 0);
      expect(js).toBeGreaterThan(0.7 * r.rafMs); expect(js).toBeLessThan(1.3 * r.mainBusyMs + 1);
    }
  });
  it('leaves out frames whose window starts before the profile began, and idle time', () => {
    expect(s.frames.profiledCount).toBeLessThanOrEqual(s.frames.count);
    for (const r of s.frameRows.filter((x) => !x.profiled)) expect(r.jsMs).toEqual({});
    expect(s.functions.some((f) => f.name === '(idle)')).toBe(false);
  });
  it('counts GC from the GC events inside the windows, never more than the trace holds', () => {
    const ev = real();
    const main = identify(ev).rendererMain!;
    const all = ev.filter((e) => e.ph === 'X' && e.pid === main.pid && e.tid === main.tid && (e.name === 'MinorGC' || e.name === 'MajorGC')).reduce((a, e) => a + (e.dur as number) / 1000, 0);
    const got = s.frameRows.reduce((a, r) => a + r.gcMs, 0);
    expect(all).toBeGreaterThan(0);
    expect(got).toBeGreaterThan(0); expect(got).toBeLessThanOrEqual(all + 1e-6);
  });
  it('notes a second CPU profile in the renderer process (workers), and the buckets stay those of the main-thread profile', () => {
    const ev = clone(real());
    const prof = ev.find((e) => e.name === 'Profile')!;
    // One value changed: a Profile of another thread of the same process (what a worker would write), with its own id and no chunks.
    ev.push({ ...clone([prof])[0], tid: prof.tid + 1, id: '0x2' });
    const w = summarizeTrace(ev);
    expect(w.notes.join(' ')).toMatch(/2 CPU profiles exist in the renderer process/);
    expect(summarizeTrace(real()).notes.join(' ')).not.toMatch(/CPU profiles exist/);
    expect(w.buckets).toEqual(s.buckets);
  });
  it('classifies call frames: url shapes for three.js, node_modules and our code; native frames by name', () => {
    const c = (functionName: string, url: string, scriptId: number | string = 5, codeType = 'JS') => classifyCallFrame({ functionName, url, scriptId, codeType });
    expect(c('renderBufferDirect', 'http://localhost:5173/node_modules/three/build/three.module.js')).toBe('three');
    expect(c('render', 'http://localhost:5173/node_modules/.vite/deps/three.js')).toBe('three');
    expect(c('render', 'https://x/assets/three-AbC123xy.js')).toBe('three');
    expect(c('tick', 'http://localhost:5173/src/main.ts')).toBe('ours');
    expect(c('x', 'http://localhost:5173/node_modules/.vite/deps/zod.js')).toBe('otherLib');
    expect(c('threeDs', 'http://localhost:5173/src/threeDs.ts')).toBe('ours');
    expect(c('drawElements', '', 0)).toBe('webgl');
    expect(c('multiDrawArraysInstancedBaseInstanceWEBGL', '', 0)).toBe('webgl');
    expect(c('now', '', 0)).toBe('nativeApi');
    expect(c('(program)', '', 0, 'other')).toBe('program');
    expect(c('(garbage collector)', '', 0, 'other')).toBe('gc');
    expect(c('(idle)', '', 0, 'other')).toBe('idle');
    expect(c('anonymous', '', 11)).toBe('ours');
    expect(classifyCallFrame({ functionName: 'a', url: 'https://x/assets/index-1.js' }, 'node_modules/three/src/renderers/WebGLRenderer.js')).toBe('three');
    expect(isWebGlApiName('texImage2D')).toBe(true); expect(isWebGlApiName('requestAnimationFrame')).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('GPU-process and viz threads', () => {
  const ev = real();
  const s = summarizeTrace(ev);
  const t = identify(ev);
  it('reports only event names the trace holds on that thread, with self time never above total', () => {
    for (const [rep, th] of [[s.gpu.main, t.gpuMain], [s.gpu.viz, t.viz]] as const) {
      expect(rep).not.toBeNull();
      expect(rep!.topEvents.length).toBeGreaterThan(5);
      expect(rep!.topEvents.length).toBeLessThanOrEqual(20);
      const names = new Set(ev.filter((e) => e.ph === 'X' && e.pid === th!.pid && e.tid === th!.tid).map((e) => e.name));
      for (const e of rep!.topEvents) { expect(names.has(e.name)).toBe(true); expect(e.selfMs).toBeLessThanOrEqual(e.totalMs + 1e-9); expect(e.calls).toBeGreaterThan(0); }
      const sorted = [...rep!.topEvents].sort((a, b) => b.selfMs - a.selfMs);
      expect(rep!.topEvents.map((e) => e.name)).toEqual(sorted.map((e) => e.name));
      expect(rep!.busyMsPerFrame!.median).toBeGreaterThan(0);
    }
  });
  it('self time by stack discipline: a child is not counted in its parent', () => {
    const xs: TraceEvent[] = [
      { ph: 'X', name: 'A', pid: 1, tid: 1, ts: 0, dur: 100 }, { ph: 'X', name: 'B', pid: 1, tid: 1, ts: 10, dur: 30 }, { ph: 'X', name: 'C', pid: 1, tid: 1, ts: 15, dur: 5 },
      { ph: 'X', name: 'D', pid: 1, tid: 1, ts: 200, dur: 10 },
    ];
    const self = Object.fromEntries(selfTimes(xs).map((x) => [x.ev.name, x.selfUs]));
    expect(self).toEqual({ A: 70, B: 25, C: 5, D: 10 });
    expect(unionIntervals([[0, 10], [5, 20], [30, 40]])).toEqual([[0, 20], [30, 40]]);
    expect(overlapUs([[0, 20], [30, 40]], 10, 35)).toBe(15);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('presentation: late, partial, dropped, and what preceded them', () => {
  const ev = real();
  const base = summarizeTrace(ev);
  it('flags exactly the frames presented more than 1.5 refresh after the previous one, each preceded by the main thread (the page\'s only slow thing)', () => {
    const refresh = base.frames.refreshMs as number;
    const late = base.frameRows.filter((r) => r.status === 'late');
    expect(late.length).toBe(base.presentation.late);
    for (const r of late) { expect(r.presentGapMs).toBeGreaterThan(1.5 * refresh); expect(r.precededBy?.cause).toBe('main'); expect(r.rafMs).toBeGreaterThan(25); }
    for (const r of base.frameRows.filter((x) => x.status === 'ok' && x.presentGapMs !== null)) expect(r.presentGapMs as number).toBeLessThanOrEqual(1.5 * refresh + 1e-9);
    expect(base.presentation.missed.length).toBe(base.presentation.late + base.presentation.partial + base.presentation.dropped + base.presentation.unpresented);
  });
  it('lists the compositor frame states that exist in the trace', () => {
    expect(Object.keys(base.presentation.pipelineReporterStates).length).toBeGreaterThan(0);
    for (const k of Object.keys(base.presentation.pipelineReporterStates)) expect(k).toMatch(/^STATE_/);
    expect(base.presentation.frameDisplayed!.count).toBeGreaterThan(50);
  });
  // One value of the real events changed per test below.
  const mainReporterBegin = (copy: TraceEvent[], atTs: number): TraceEvent => {
    const bs = copy.filter((e) => e.name === 'PipelineReporter' && e.ph === 'b' && (e.args?.frame_reporter as { frame_type?: string }).frame_type !== 'FORKED' && e.ts <= atTs);
    return bs.reduce((a, b) => (b.ts > a.ts ? b : a));
  };
  it('a presented time moved 40 ms later makes that frame late (and only that one more)', () => {
    const copy = clone(ev);
    const k = base.frameRows.findIndex((r, i) => i > 20 && i < 40 && r.status === 'ok' && r.presentedUs !== null && base.frameRows.slice(i - 3, i + 4).every((x) => x.status === 'ok'));
    expect(k).toBeGreaterThan(0);
    const row = base.frameRows[k];
    // Both the main-frame reporter and its compositor-only twin end at the present: move every end at that instant.
    const ends = copy.filter((x) => x.name === 'PipelineReporter' && x.ph === 'e' && x.ts === row.presentedUs);
    expect(ends.length).toBeGreaterThan(0);
    for (const e of ends) e.ts += 40_000;
    const s = summarizeTrace(copy);
    expect(s.frameRows[k].status).toBe('late');
    expect(s.presentation.late).toBeGreaterThanOrEqual(base.presentation.late + 1);
  });
  it('a compositor state STATE_DROPPED is a dropped frame; STATE_PRESENTED_PARTIAL is partial', () => {
    for (const [state, key] of [['STATE_DROPPED', 'dropped'], ['STATE_PRESENTED_PARTIAL', 'partial']] as const) {
      const copy = clone(ev);
      const k = base.frameRows.findIndex((r, i) => i > 20 && r.status === 'ok');
      const faf = copy.filter((e) => e.name === FRAME_EVENT && e.ph === 'X').sort((a, b) => a.ts - b.ts)[k];
      (mainReporterBegin(copy, faf.ts).args!.frame_reporter as { state: string }).state = state;
      const s = summarizeTrace(copy);
      expect(s.frameRows[k].status).toBe(key === 'dropped' ? 'dropped' : s.frameRows[k].status === 'late' ? 'late' : 'partial');
      expect(s.presentation[key]).toBeGreaterThanOrEqual(1);
    }
  });
  it('--refresh-ms pins the refresh instead of deriving it, and a very slow pin flags nothing', () => {
    expect(summarizeTrace(ev, { refreshMs: 1000 }).presentation.late).toBe(0);
    expect(summarizeTrace(ev, { refreshMs: 1000 }).frames.refreshSource).toBe('override');
    expect(summarizeTrace(ev, { refreshMs: 5 }).presentation.late).toBeGreaterThan(base.presentation.late);
  });
  it('falls back to Display::FrameDisplayed, marked approximate, when the trace has no compositor frame reporter', () => {
    const s = summarizeTrace(ev.filter((e) => e.name !== 'PipelineReporter'));
    expect(s.frames.presentSource).toMatch(/approximate/);
    expect(s.notes.join(' ')).toMatch(/no PipelineReporter/);
    expect(s.frameRows.filter((r) => r.presentedUs !== null).length).toBeGreaterThan(50);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('the summary reports and the summary CLI', () => {
  const s = summarizeTrace(real(), { source: 'fixture' });
  it('lists the event names every measure used and how many the trace held, so a renamed event cannot read as zero cost', () => {
    const used = Object.fromEntries(s.namesUsed.map((n) => [n.measure, n.found]));
    expect(used['frame delimiter']['FireAnimationFrame (X)']).toBe(s.frames.count);
    expect(used['presentation (per frame)']['PipelineReporter (b)']).toBeGreaterThan(0);
    expect(used['JS by function (CPU profile)']['ProfileChunk (P)']).toBeGreaterThan(0);
    expect(used['thread and process identity']['thread_name (M)']).toBeGreaterThan(5);
    const none = summarizeTrace(real().filter((e) => e.name !== 'MinorGC'));
    expect(none.namesUsed.find((n) => n.measure === 'GC')!.found['MinorGC (X)']).toBe(0);
  });
  it('writes a markdown with the top functions, the bucket split, the GPU tables and the missed frames', () => {
    const md = formatSummaryMd(s);
    for (const h of ['## Frames', '## Main-thread time by bucket', '## Top ', '## GPU process main thread', '## Viz compositor thread', '## Presentation', '## Event names used']) expect(md).toContain(h);
    expect(md).toContain('spin');
    expect(md.length).toBeGreaterThan(3000);
    expect(md).not.toMatch(new RegExp(`[${String.fromCharCode(0x2013)}${String.fromCharCode(0x2014)}]`));
    expect(s.functions.length).toBeLessThanOrEqual(40);
    for (const b of BUCKETS) expect(md).toContain(s.buckets.find((x) => x.bucket === b)!.text);
  });
  it('CLI: writes summary.json and summary.md, exits 0; bad arguments exit 64', async () => {
    const dir = tmp();
    expect(await summaryMain([FIXTURE, '--out', dir])).toBe(0);
    const j = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) as TraceSummary;
    expect(j.frames.count).toBe(s.frames.count);
    expect(readFileSync(join(dir, 'summary.md'), 'utf8')).toContain('# Trace summary');
    expect(await summaryMain([])).toBe(64);
    expect(await summaryMain([join(dir, 'missing.json.gz')])).toBe(64);
    expect(() => parseSummaryArgs([FIXTURE, '--refresh-ms', '0'])).toThrow(/positive/);
    expect(() => parseSummaryArgs([FIXTURE, '--nope'])).toThrow(/unknown flag/);
    expect(parseSummaryArgs([FIXTURE, '--refresh-ms', '16.7']).refreshMs).toBe(16.7);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('perf-trace arguments', () => {
  const now = () => new Date('2026-12-12T01:02:03.456Z');
  it('defaults: the scenario\'s own preset, no target, no panels, 5 s, a dated label', () => {
    const o = parseTraceArgs(['--scenario', 'eastham-square'], now);
    expect(o).toMatchObject({ scenario: 'eastham-square', preset: null, target: null, panels: [], seconds: 5, attended: false });
    expect(o.label).toBe('trace-eastham-square-20261212T010203Z');
  });
  it('parses the full command from the task', () => {
    const o = parseTraceArgs(['--scenario', 'eastham-square', '--preset', 'low', '--target', '1890x1060@1.5', '--panels', 'F12, F8', '--seconds', '8', '--label', 'a.b-c', '--runs-dir', '/x/y', '--attended', '--param', 'k=v', '--attach'], now);
    expect(o).toMatchObject({ preset: 'low', target: { width: 1890, height: 1060, dpr: 1.5 }, panels: ['F12', 'F8'], seconds: 8, label: 'a.b-c', runsDir: '/x/y', attended: true });
  });
  it('rejects bad input with a one-line message (exit 64 in main)', () => {
    for (const bad of [[], ['--scenario'], ['--scenario', 'a', '--preset', 'ultra'], ['--scenario', 'a', '--target', '1890x1060'], ['--scenario', 'a', '--panels', 'F12,??'], ['--scenario', 'a', '--seconds', '0'],
      ['--scenario', 'a', '--label', '../x'], ['--scenario', 'a', '--bogus', '1'], ['stray']]) expect(() => parseTraceArgs(bad, now)).toThrow();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('--preset applies the WHOLE quality tier', () => {
  const s = loadScenario('eastham-square');
  it('every tier row of the new preset reaches the rows the page is given, for every preset', () => {
    for (const p of GFX_PRESET_ORDER) {
      const o = withPreset(s, p);
      expect(o.preset).toBe(p);
      expect(scenarioTierRows(o)).toEqual({ ...TIER_ROWS[p] });
      // The consumer: the page expression the tool evaluates, not the record. Preset first, then each row.
      const js = applyPinsJs(o);
      expect(js).toContain(`ac.gfx.setPreset(${JSON.stringify(p)}, { persist: false, clearOverrides: true })`);
      expect(js).toContain(`rows = ${JSON.stringify({ ...TIER_ROWS[p] })}`);
    }
  });
  it('changing only the preset would NOT do it: the scenario\'s own rows stay (the trap this guards)', () => {
    const naive = { ...s, preset: 'classic' as const };
    expect(scenarioTierRows(naive)).not.toEqual({ ...TIER_ROWS.classic });
    expect(scenarioTierRows(withPreset(s, 'classic'))).toEqual({ ...TIER_ROWS.classic });
  });
  it('is the identity without --preset or for the scenario\'s own preset, and the result is still a valid scenario', () => {
    expect(withPreset(s, null)).toBe(s);
    expect(withPreset(s, s.preset)).toBe(s);
    for (const p of GFX_PRESET_ORDER) expect(() => parseScenario(JSON.stringify(withPreset(s, p)))).not.toThrow();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('window metrics', () => {
  /** Frames at the given rAF intervals (the first frame of a recording carries 0, as the recorder writes it). */
  const frames = (intervals: number[], work = 5): RecordedFrame[] => [0, ...intervals].map((rafIntervalMs, i) => ({ cost: { hud: work + (i % 3), 'render.submit': 2, rafIntervalMs, frameIntervalMs: rafIntervalMs }, context: { drawCalls: 100 + i } }));
  it('effective fps from the mean interval, slow % against 1.5 x refresh, work and draw-call medians', () => {
    const m = windowMetrics(frames([16.7, 16.7, 33.4, 16.7, 16.7, 16.7, 33.4, 16.7, 16.7, 16.7]), 5, 16.7);
    expect(m.frames).toBe(11);
    expect(m.effectiveFps).toBeCloseTo(1000 / 20.04, 1);
    expect(m.slowPct).toBeCloseTo(20, 5);
    expect(m.slowThresholdMs).toBeCloseTo(25.05, 5);
    expect(m.workMs.median).toBe(6);
    expect(m.phasesMs['render.submit']).toBe(2);
    expect(m.drawCallsMedian).toBe(105);
    expect(m.gpuMs.median).toBeNull();
  });
  it('without a refresh there is an fps and no slow %; with no frames, nothing (never 0)', () => {
    const m = windowMetrics(frames([20, 20, 20]), 5, null);
    expect(m.effectiveFps).toBeCloseTo(50, 5); expect(m.slowPct).toBeNull();
    const e = windowMetrics([], 5, 16.7);
    expect(e.effectiveFps).toBeNull(); expect(e.workMs.median).toBeNull();
  });
  it('tracing overhead is traced minus untraced, null where either side has no number', () => {
    const u = windowMetrics(frames([16.7, 16.7, 16.7, 16.7]), 5, 16.7);
    const t = windowMetrics(frames([20, 20, 20, 20]), 5, 16.7);
    const o = tracingOverhead(u, t);
    expect(o.effectiveFps).toBeCloseTo(50 - 1000 / 16.7, 5);
    expect(tracingOverhead(u, windowMetrics([], 5, 16.7)).effectiveFps).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
/** A CDP session that serves the real fixture bytes the way Chrome does: Tracing.end completes, IO.read hands the gzip stream out base64, in chunks. */
function fakeCdp(bytes: Buffer, o: { dataLoss?: boolean; neverComplete?: boolean; noStream?: boolean; usage?: number[] } = {}): TraceCdp & { calls: Array<{ method: string; params?: Record<string, unknown> }> } {
  const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
  const listeners = new Map<string, Array<(p: Record<string, unknown>) => void>>();
  let off = 0;
  const chunk = Math.ceil(bytes.length / 3);
  return {
    calls,
    once(event, cb) { const a = listeners.get(event) ?? []; a.push(cb); listeners.set(event, a); calls.push({ method: `once:${event}` }); },
    on(event, cb) { const a = listeners.get(event) ?? []; a.push(cb); listeners.set(event, a); calls.push({ method: `on:${event}` }); },
    async send(method, params) {
      calls.push({ method, ...(params ? { params } : {}) });
      if (method === 'Tracing.start') for (const u of o.usage ?? []) for (const cb of listeners.get('Tracing.bufferUsage') ?? []) cb({ percentFull: u / 100, eventCount: 1, value: u / 100 });
      if (method === 'Tracing.end') {
        if (!o.neverComplete) setTimeout(() => { for (const cb of listeners.get('Tracing.tracingComplete') ?? []) cb({ ...(o.noStream ? {} : { stream: 'h1' }), dataLossOccurred: o.dataLoss === true }); }, 5);
        return {};
      }
      if (method === 'IO.read') {
        const part = bytes.subarray(off, off + chunk); off += chunk;
        return { data: part.toString('base64'), base64Encoded: true, eof: off >= bytes.length };
      }
      return {};
    },
  };
}

describe('recording the trace over CDP', () => {
  const bytes = readFileSync(FIXTURE);
  it('starts a browser-level gzip stream trace with the task\'s categories, listening for completion first, and writes the stream bytes verbatim', async () => {
    const cdp = fakeCdp(bytes);
    const h = await startTrace(cdp);
    const start = cdp.calls.find((c) => c.method === 'Tracing.start')!;
    expect(cdp.calls.findIndex((c) => c.method === 'once:Tracing.tracingComplete')).toBeLessThan(cdp.calls.findIndex((c) => c.method === 'Tracing.start'));
    expect(start.params).toMatchObject({ transferMode: 'ReturnAsStream', streamCompression: 'gzip', bufferUsageReportingInterval: TRACE_BUFFER_REPORT_MS });
    expect((start.params!.traceConfig as Record<string, unknown>)).toMatchObject({ recordMode: 'recordAsMuchAsPossible', traceBufferSizeInKb: TRACE_BUFFER_KB });
    expect(TRACE_BUFFER_KB).toBeGreaterThanOrEqual(200_000);
    expect((start.params!.traceConfig as { includedCategories: string[] }).includedCategories).toEqual([...TRACE_CATEGORIES]);
    for (const c of ['toplevel', 'benchmark', 'gpu', 'viz', 'cc', 'blink', 'v8', 'devtools.timeline', 'disabled-by-default-devtools.timeline', 'disabled-by-default-devtools.timeline.frame',
      'disabled-by-default-v8.cpu_profiler', 'disabled-by-default-gpu.service', 'disabled-by-default-gpu.device', 'latencyInfo', 'renderer.scheduler', 'input']) expect(TRACE_CATEGORIES).toContain(c);
    const file = join(tmp(), 'x', 'trace.json.gz');
    const r = await stopTraceToFile(cdp, h, file);
    expect(r).toEqual({ bytes: bytes.length, dataLossOccurred: false });
    expect(readFileSync(file).equals(bytes)).toBe(true);
    expect(cdp.calls.filter((c) => c.method === 'IO.read').length).toBe(3);
    expect(cdp.calls.at(-1)!.method).toBe('IO.close');
    expect(summarizeTrace(readTraceFile(file)).frames.count).toBeGreaterThan(60);
  });
  it('keeps the fullest Tracing.bufferUsage report, null when the browser sent none', async () => {
    const a = fakeCdp(bytes, { usage: [20, 70, 40] });
    expect((await startTrace(a)).bufferPercentFull()).toBeCloseTo(70, 9);
    expect((await startTrace(fakeCdp(bytes))).bufferPercentFull()).toBeNull();
  });
  it('a disk write error rejects instead of crashing the process', async () => {
    const cdp = fakeCdp(bytes);
    // A directory where the file should go: the write stream errors (EISDIR) asynchronously, which without a listener is an uncaught exception.
    await expect(stopTraceToFile(cdp, await startTrace(cdp), tmp())).rejects.toThrow(/EISDIR|directory/i);
  });
  it('reports data loss, a missing stream handle and a completion that never comes', async () => {
    const dl = fakeCdp(bytes, { dataLoss: true });
    expect((await stopTraceToFile(dl, await startTrace(dl), join(tmp(), 'a.gz'))).dataLossOccurred).toBe(true);
    const ns = fakeCdp(bytes, { noStream: true });
    await expect(stopTraceToFile(ns, await startTrace(ns), join(tmp(), 'b.gz'))).rejects.toThrow(/no stream handle/);
    const nv = fakeCdp(bytes, { neverComplete: true });
    await expect(stopTraceToFile(nv, await startTrace(nv), join(tmp(), 'c.gz'), 50)).rejects.toThrow(/did not arrive/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('the run: order, refusals, exit codes, what is written', () => {
  const bytes = readFileSync(FIXTURE);
  const ENV: Environment = { renderer: 'ANGLE (AMD, Radeon RX 570, D3D11)', software: false, mode: 'headless', userAgent: 'HeadlessChrome/148', devicePixelRatio: 1, inner: [1568, 775], drawingBuffer: [1568, 775], rendererPixelRatio: 1, panelsOpen: false, panelIds: [], visibility: 'visible' };
  const PRE = { ok: true, reasons: [], errors: [], facts: {} } as unknown as PreflightResult;
  const frames60 = (n: number): RecordedFrame[] => [0, ...Array.from({ length: n }, () => 16.7)].map((r) => ({ cost: { hud: 6, rafIntervalMs: r }, context: {} }));
  const okReport = { held: true, checks: [], state: {} } as never;

  interface Knobs { restoreProblems?: string[]; restoreThrows?: boolean; usage?: number[]; openRefusal?: string; env?: Partial<Environment>; arrived?: boolean; held?: boolean; applied?: boolean; pinsEnd?: boolean; dataLoss?: boolean; traceBytes?: Buffer }
  function build(k: Knobs = {}): { deps: TraceDeps; log: string[]; calls: string[]; cdp: ReturnType<typeof fakeCdp> } {
    const calls: string[] = []; const log: string[] = [];
    const cdp = fakeCdp(k.traceBytes ?? bytes, { dataLoss: k.dataLoss, ...(k.usage ? { usage: k.usage } : {}) });
    const base = { ...cdp, calls: cdp.calls };
    const tracedCdp: TraceCdp = { once: base.once.bind(base), on: base.on!.bind(base), send: async (m, p) => { calls.push(`cdp:${m}`); return cdp.send(m, p); } };
    const session: TraceSession = {
      refreshMs: 16.7, wait: async () => { calls.push('wait'); },
      environment: async () => ({ ...ENV, ...k.env }),
      enterScenario: async () => { calls.push('enter'); return { arrived: k.arrived !== false, report: k.arrived === false ? null : { ...(okReport as object), held: k.held !== false, checks: k.held === false ? [{ pin: 'timeOfDay', want: 0.5, got: 0.1, ok: false }] : [] } as never, ...(k.arrived === false ? { failure: 'no arrival' } : {}) }; },
      applyConditions: async (): Promise<Conditions> => { calls.push('conditions'); return k.applied === false ? { applied: false, steps: ['canvas'], reason: 'drawing buffer 1x1', after: null } : { applied: true, steps: ['canvas', 'dpr'], after: { ...ENV, devicePixelRatio: 1.5, inner: [1890, 1060], drawingBuffer: [2835, 1590] } }; },
      recordWindow: async () => { calls.push('record'); return frames60(100); },
      traceCdp: () => tracedCdp,
      pinsHeldAtEnd: async () => k.pinsEnd !== false,
      restore: async () => { calls.push('restore'); if (k.restoreThrows) throw new Error('window bounds did not return'); return k.restoreProblems ?? []; },
    };
    const deps: TraceDeps = {
      loadScenario: (n) => loadScenario(n), runLive: async (fn) => fn(PRE), closeOwnPages: async () => { calls.push('closeOwnPages'); },
      openSession: async () => { calls.push('open'); if (k.openRefusal) throw new TraceRefusal(k.openRefusal); return { session, close: async () => { calls.push('close'); } }; }, now: () => new Date('2026-12-12T00:00:00Z'), log: (s) => log.push(s),
    };
    return { deps, log, calls, cdp };
  }
  const opts = (over: Partial<TraceOptions> = {}): TraceOptions => ({ ...parseTraceArgs(['--scenario', 'eastham-square', '--target', '1890x1060@1.5', '--panels', 'F12', '--preset', 'low']), runsDir: tmp(), label: 'r1', settleMs: 10, ...over });

  it('happy path: untraced window, then the traced one with the trace running around it, then summary files; exit 0', async () => {
    const o = opts(); const { deps, calls } = build();
    const { run, exitCode } = await runTrace(o, deps);
    expect(exitCode).toBe(0);
    expect(calls.filter((c) => !c.startsWith('cdp:IO'))).toEqual(['open', 'enter', 'conditions', 'wait', 'record', 'cdp:Tracing.start', 'wait', 'record', 'cdp:Tracing.end', 'restore', 'close', 'closeOwnPages']);
    const dir = join(o.runsDir, 'r1');
    for (const f of ['trace.json.gz', 'trace-run.json', 'summary.json', 'summary.md']) expect(existsSync(join(dir, f))).toBe(true);
    expect(readFileSync(join(dir, 'trace.json.gz')).equals(bytes)).toBe(true);
    const j = JSON.parse(readFileSync(join(dir, 'trace-run.json'), 'utf8'));
    expect(j.options).toMatchObject({ preset: 'low', scenarioPreset: 'high', target: '1890x1060@1.5', panels: ['F12'], seconds: 5 });
    expect(j.environment).toMatchObject({ renderer: ENV.renderer, mode: 'headless', devicePixelRatio: 1, inner: [1568, 775], drawingBuffer: [1568, 775] });
    expect(j.environmentAfterConditions).toMatchObject({ devicePixelRatio: 1.5, inner: [1890, 1060], drawingBuffer: [2835, 1590] });
    expect(j.untraced.frames).toBe(101); expect(j.traced.frames).toBe(101);
    expect(j.tracingOverhead).toHaveProperty('effectiveFps');
    expect(j.files['trace.json.gz']).toBe(bytes.length);
    expect(j.summary.frames).toBe(run!.summary!.frames); expect(j.summary.frames).toBeGreaterThan(60);
    expect(j.trace.problem).toBeNull();
    expect(formatTraceRun(run!).join('\n')).toMatch(/^untraced: .*\n(.*\n)?traced: /m);
  });

  it('refusals exit 3 with the reason, record nothing past them, and still restore and close', async () => {
    const cases: Array<[Knobs, RegExp, string[]]> = [
      [{ env: { software: true, renderer: 'Google SwiftShader' } }, /software rasteriser/, ['open']],
      [{ env: { mode: 'headed', visibility: 'hidden' } }, /hidden window/, ['open']],
      [{ arrived: false }, /no arrival/, ['open', 'enter']],
      [{ held: false }, /pin did not hold.*timeOfDay/, ['open', 'enter']],
      [{ applied: false }, /did not take effect: drawing buffer/, ['open', 'enter', 'conditions']],
    ];
    for (const [k, re, upto] of cases) {
      const o = opts({ label: `ref-${upto.length}-${String(k.applied)}-${String(k.held)}` }); const { deps, calls } = build(k);
      const { run, exitCode } = await runTrace(o, deps);
      expect(exitCode).toBe(3);
      expect(run!.refusals.join(' ')).toMatch(re);
      expect(calls.slice(0, upto.length)).toEqual(upto);
      expect(calls).not.toContain('record');
      expect(calls.slice(-3)).toEqual(['restore', 'close', 'closeOwnPages']);
      expect(existsSync(join(o.runsDir, o.label, 'trace-run.json'))).toBe(true);
    }
  });

  it('a trace without the GPU process exits 3 and says so; the run file keeps both windows', async () => {
    const noGpu = clone(real()).filter((e) => !(e.ph === 'M' && e.name === 'thread_name' && (e.args as { name: string }).name === 'CrGpuMain'));
    const o = opts({ label: 'nogpu' });
    const { deps } = build({ traceBytes: gzipSync(Buffer.from(JSON.stringify({ traceEvents: noGpu }))) });
    const { run, exitCode } = await runTrace(o, deps);
    expect(exitCode).toBe(3);
    expect(run!.trace!.problem).toMatch(/CrGpuMain/);
    expect(run!.refusals.join(' ')).toMatch(/lacks what the analysis needs/);
    expect(run!.untraced).not.toBeNull(); expect(run!.traced).not.toBeNull();
  });

  it('a pin that no longer holds at the end, and trace data loss, are recorded (the first fails the run, the second is a note)', async () => {
    const a = await runTrace(opts({ label: 'pins-end' }), build({ pinsEnd: false }).deps);
    expect(a.exitCode).toBe(3); expect(a.run!.refusals.join(' ')).toMatch(/no longer held/);
    const b = await runTrace(opts({ label: 'loss' }), build({ dataLoss: true }).deps);
    expect(b.exitCode).toBe(0); expect(b.run!.trace!.dataLossOccurred).toBe(true); expect(b.run!.notes.join(' ')).toMatch(/dataLossOccurred/);
  });

  it('trace-run.json never echoes a credential parameter, whichever string it arrived in', async () => {
    const o = opts({ label: 'redact' });
    const { run } = await runTrace(o, build({ env: { userAgent: 'UA https://h/?account=acct1&password=pw-one&cb=1' } }).deps);
    const text = readFileSync(join(o.runsDir, 'redact', 'trace-run.json'), 'utf8');
    expect(text).toContain(`account=${REDACTED}&password=${REDACTED}&cb=1`);
    expect(leakProblems(text)).toEqual([]);
    expect(run!.environment!.userAgent, 'the in-memory record is the raw one; only what is written is redacted').toContain('pw-one');
    for (const f of ['summary.json', 'summary.md']) expect(leakProblems(readFileSync(join(o.runsDir, 'redact', f), 'utf8')), f).toEqual([]);
  });

  it('a browser that cannot trace is a stated refusal (exit 3, in trace-run.json), not a crash, and nothing was recorded', async () => {
    const o = opts({ label: 'noses' }); const { deps, calls } = build({ openRefusal: 'tracing needs a Browser-level CDP session (persistent profile)' });
    const { run, exitCode } = await runTrace(o, deps);
    expect(exitCode).toBe(3);
    expect(run!.refusals.join(' ')).toMatch(/Browser-level CDP session/);
    expect(calls).toEqual(['open', 'closeOwnPages']);
    expect(JSON.parse(readFileSync(join(o.runsDir, 'noses', 'trace-run.json'), 'utf8')).refusals[0]).toMatch(/persistent profile/);
  });

  it('a trace with the threads but no frames exits 3 with the summary files kept (the CLI agrees)', async () => {
    const noFrames = real().filter((e) => e.name !== FRAME_EVENT);
    const o = opts({ label: 'noframes' });
    const { run, exitCode } = await runTrace(o, build({ traceBytes: gzipSync(Buffer.from(JSON.stringify({ traceEvents: noFrames }))) }).deps);
    expect(exitCode).toBe(3);
    expect(run!.refusals.join(' ')).toMatch(/no usable frames: no FireAnimationFrame/);
    expect(existsSync(join(o.runsDir, 'noframes', 'summary.md'))).toBe(true);
    expect(run!.summary!.frames).toBe(0);
  });

  it('a revert that did not take (returned or thrown) fails the run and is in trace-run.json, after the numbers were recorded', async () => {
    for (const [k, re] of [[{ restoreProblems: ['reverting --target/--panels failed: browser not back at base'] }, /not restored: reverting --target\/--panels failed: browser not back/], [{ restoreThrows: true }, /not restored: restore threw: window bounds did not return/]] as const) {
      const o = opts({ label: `rest-${Object.keys(k)[0]}` });
      const { run, exitCode } = await runTrace(o, build(k as Knobs).deps);
      expect(exitCode).toBe(3);
      expect(run!.refusals.join(' ')).toMatch(re);
      expect(run!.summary!.frames).toBeGreaterThan(60);
      expect(JSON.parse(readFileSync(join(o.runsDir, o.label, 'trace-run.json'), 'utf8')).refusals.join(' ')).toMatch(re);
    }
    // and a clean restore changes nothing
    expect((await runTrace(opts({ label: 'rest-ok' }), build().deps)).exitCode).toBe(0);
  });

  it('a trace that cannot be parsed keeps the file, writes trace-run.json with the refusal and exits 3 (never exit 1 without a record)', async () => {
    const o = opts({ label: 'corrupt' });
    const { run, exitCode } = await runTrace(o, build({ traceBytes: bytes.subarray(0, 200) }).deps);
    expect(exitCode).toBe(3);
    expect(run!.refusals.join(' ')).toMatch(/could not be summarized.*perf-trace-summary/);
    expect(existsSync(join(o.runsDir, 'corrupt', 'trace.json.gz'))).toBe(true);
    expect(existsSync(join(o.runsDir, 'corrupt', 'trace-run.json'))).toBe(true);
  });

  it('records the trace buffer usage and notes a nearly full buffer', async () => {
    const a = await runTrace(opts({ label: 'buf-lo' }), build({ usage: [10, 35] }).deps);
    expect(a.run!.trace!.bufferPercentFull).toBeCloseTo(35, 9);
    expect(a.run!.notes.join(' ')).not.toMatch(/% full/);
    const b = await runTrace(opts({ label: 'buf-hi' }), build({ usage: [93, 95] }).deps);
    expect(b.run!.trace!.bufferPercentFull).toBeCloseTo(95, 9);
    expect(b.run!.notes.join(' ')).toMatch(/at least 95% full/);
  });

  it('an unknown scenario is a usage error before the lock; a preflight skip passes its code through without opening a browser', async () => {
    const { deps, calls } = build();
    expect((await runTrace(opts({ scenario: 'no-such-scenario' }), deps)).exitCode).toBe(64);
    expect(calls).toEqual([]);
    const skip: TraceDeps = { ...deps, runLive: async () => 10 };
    expect((await runTrace(opts(), skip)).exitCode).toBe(10);
    expect(calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A real trace of the game (a slice of a perf-trace run, tools/slice-trace.ts): the page has THREE requestAnimationFrame callbacks, so Chrome writes three FireAnimationFrame events per vsync.
const GAME_SLICE = join(__dirname, 'fixtures', 'trace', 'edge-game-3cb-slice.trace.json.gz');

describe('frames in a real trace of the game: one frame per vsync, not one per rAF callback', () => {
  const ev = readTraceFile(GAME_SLICE);
  const s = summarizeTrace(ev, { refreshMs: 16.7 });
  const top = identify(ev);
  // The independent count: the FireAnimationFrame events on the renderer main thread, and the distinct BeginMainFrame tasks that contain them.
  const mainXs = ev.filter((e) => e.ph === 'X' && e.pid === top.rendererMain!.pid && e.tid === top.rendererMain!.tid);
  const cbs = mainXs.filter((e) => e.name === FRAME_EVENT);
  const begins = mainXs.filter((e) => e.name === 'ProxyMain::BeginMainFrame');
  const taskOf = (c: TraceEvent): TraceEvent | undefined => begins.find((b) => b.ts <= c.ts && b.ts + (b.dur as number) >= c.ts + (c.dur as number));
  const tasks = new Set(cbs.map((c) => taskOf(c)?.ts));

  it('the trace is the shape that broke the one-frame-per-callback reading: about three callbacks per frame', () => {
    expect(cbs.length).toBeGreaterThan(60);
    expect(tasks.has(undefined)).toBe(false);
    expect(cbs.length / tasks.size).toBeGreaterThan(2.5); expect(cbs.length / tasks.size).toBeLessThan(3.5);
  });
  it('counts one frame per BeginMainFrame task, with every callback of it summed and no empty windows', () => {
    expect(s.frames.count).toBe(tasks.size);
    expect(s.frames.callbackCount).toBe(cbs.length);
    expect(s.frameRows.every((r) => r.callbacks === 3)).toBe(true);
    const sumOf = (task: number): number => cbs.filter((c) => taskOf(c)!.ts === task).reduce((a, c) => a + (c.dur as number) / 1000, 0);
    const byStart = [...tasks].sort((a, b) => (a as number) - (b as number)) as number[];
    s.frameRows.forEach((r, i) => expect(r.rafMs).toBeCloseTo(sumOf(byStart[i]), 6));
    expect(Math.min(...s.frameRows.slice(0, -1).map((r) => r.windowMs)), 'no zero-width frame windows').toBeGreaterThan(8);
    expect(s.perFrame.windowMs!.median).toBeGreaterThan(15); expect(s.perFrame.windowMs!.median).toBeLessThan(45);
    expect(s.perFrame.mainBusyMs!.median).toBeGreaterThan(5);
    expect(s.perFrame.gpuMainBusyMs!.median).toBeGreaterThan(1);
  });
  it('profile milliseconds per frame are per VSYNC: they add up to the frame window, not a third of it', () => {
    const med = s.perFrame.jsSampledMs!.median as number;
    expect(med).toBeGreaterThan(0.6 * s.perFrame.windowMs!.median!); expect(med).toBeLessThan(1.1 * s.perFrame.windowMs!.median!);
  });
  it('says what the (program) samples were inside, from trace events that exist on the main thread', () => {
    expect(s.programUnder.length).toBeGreaterThan(2);
    const names = new Set(mainXs.map((e) => e.name));
    for (const u of s.programUnder) if (u.name !== '(no trace event covers the sample)') expect(names.has(u.name), u.name).toBe(true);
    expect(s.programUnder.reduce((a, u) => a + u.share, 0)).toBeLessThanOrEqual(1.0001);
    expect(s.programUnder[0].share).toBeGreaterThan(s.programUnder[1].share);
    expect(formatSummaryMd(s)).toMatch(/\(program\) is [\d.]+ ms\/frame\. What the trace shows the main thread inside/);
  });
  it('puts three.js method names found in the bundled chunk in their own bucket, and nothing else there', () => {
    const named = s.functions.filter((f) => f.bucket === 'threeByName');
    expect(named.length).toBeGreaterThan(0);
    for (const f of named) { expect(THREE_METHOD_NAMES.has(f.name.slice(f.name.lastIndexOf('.') + 1))).toBe(true); expect(f.file).toBeNull(); }
    expect(s.buckets.find((b) => b.bucket === 'threeByName')!.msPerFrame).toBeGreaterThan(0);
    expect(s.buckets.find((b) => b.bucket === 'three')!.msPerFrame).toBe(0);
  });
});

describe('three.js method names by name', () => {
  const bundle = 'http://127.0.0.1:3290/assets/index-D4FqXx15.js';
  it('only in a bundle chunk with no source map; a resolved file, a dev-server module or a mangled name stays where it was', () => {
    expect(classifyCallFrame({ functionName: 'updateMatrixWorld', url: bundle, scriptId: 7 })).toBe('threeByName');
    expect(classifyCallFrame({ functionName: 'Hoe.renderBufferDirect', url: bundle, scriptId: 7 })).toBe('threeByName');
    expect(classifyCallFrame({ functionName: 'updateMatrixWorld', url: bundle, scriptId: 7 }, 'src/Own.ts')).toBe('ours');
    expect(classifyCallFrame({ functionName: 'updateMatrixWorld', url: 'http://localhost:5173/src/Own.ts', scriptId: 7 })).toBe('ours');
    expect(classifyCallFrame({ functionName: 'updateMatrixWorld', url: 'http://localhost:5173/node_modules/three/build/three.module.js', scriptId: 7 })).toBe('three');
    expect(classifyCallFrame({ functionName: 'Wd', url: bundle, scriptId: 7 })).toBe('ours');
    expect(classifyCallFrame({ functionName: 'tick', url: bundle, scriptId: 7 })).toBe('ours');
  });
  it('every name is a method of a three.js class in the installed three (or a renderer closure seen in the real trace)', () => {
    const protos: Array<Record<string, unknown>> = [];
    for (const v of Object.values(THREE) as unknown[]) if (typeof v === 'function' && (v as { prototype?: unknown }).prototype) protos.push((v as { prototype: Record<string, unknown> }).prototype);
    const seen = new Set(summarizeTrace(readTraceFile(GAME_SLICE)).functions.map((f) => f.name.slice(f.name.lastIndexOf('.') + 1)));
    for (const n of THREE_METHOD_NAMES) expect(protos.some((p) => typeof Object.getOwnPropertyDescriptor(p, n)?.value === 'function') || seen.has(n), n).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Nothing private in a committed trace, or in what the tool writes to be shared.
describe('redaction: no credentials, home paths or private addresses in fixtures or in the tool\'s shared outputs', () => {
  const dir = join(__dirname, 'fixtures', 'trace');
  const textOf = (f: string): string => (f.endsWith('.gz') ? gunzipSync(readFileSync(join(dir, f))).toString('utf8') : readFileSync(join(dir, f), 'utf8'));

  it('every committed trace fixture (and its meta) is free of credential parameters, home paths and non-loopback IPv4 addresses', () => {
    const files = readdirSync(dir).filter((f) => /\.(trace\.json\.gz|trace\.json|meta\.json|json)$/.test(f));
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const f of files) expect(leakProblems(textOf(f)), f).toEqual([]);
  });

  it('the detector finds what it is for (positive controls), and lets loopback, versions and REDACTED values pass', () => {
    expect(leakProblems('ws://127.0.0.1:9100/?account=acct1&password=Secret1&cb=x')).toEqual(['account=acct1...', 'password=Secret1...']);
    expect(leakProblems('https://x/c?client-id=NO_AUTH&apikey=0ded60c75e44')).toEqual(['apikey=0ded60c75e44...']);
    // Built from pieces so this file itself holds no home-path literal (the push scan reads added lines).
    const H = '/ho' + 'me/', U = '/Us' + 'ers/', W = 'C:' + '\\' + 'Us' + 'ers' + '\\';
    expect(leakProblems(`x ${H}someone/repos/y`)).toHaveLength(1);
    expect(leakProblems(`x ${U}someone/y`)).toHaveLength(1);
    expect(leakProblems(`${W}someone\\y`)).toHaveLength(1);
    expect(leakProblems(`{"p":"${W.replace(/\\/g, '\\\\')}someone\\\\y"}`)).toHaveLength(1);
    const A = '192.' + '168.7.9', B = '10.' + '1.2.3';
    expect(leakProblems(`connect ${A}:22 and ${B}`)).toEqual([`IPv4 ${A}`, `IPv4 ${B}`]);
    expect(leakProblems('ws://127.0.0.1:3290/ HeadlessChrome/158.0.0.0 Edg/158.0.0.0 v148.0.7778.96 account=REDACTED&password=REDACTED&token=')).toEqual([]);
  });

  it('redactText replaces the VALUE of credential parameters only, in urls inside any string; redactDeep walks arrays and objects and keeps numbers', () => {
    expect(redactText('http://h/?x=1&account=acct1&password=pw-one&cb=perf&diag=1')).toBe(`http://h/?x=1&account=${REDACTED}&password=${REDACTED}&cb=perf&diag=1`);
    expect(redactText('a?apikey=abc-123&client-id=NO_AUTH&Token=zzz#frag')).toBe(`a?apikey=${REDACTED}&client-id=NO_AUTH&Token=${REDACTED}#frag`);
    expect(redactDeep({ a: ['?password=p', 3, null, { u: '&account=x"' }], n: 5 })).toEqual({ a: [`?password=${REDACTED}`, 3, null, { u: `&account=${REDACTED}"` }], n: 5 });
  });

  it('sliceEvents redacts every string of the events it keeps, and keeps the rest of the event as it was', () => {
    const base = real().find((e) => e.ph === 'X' && e.name === 'FireAnimationFrame')!;
    const leaky: TraceEvent = { ...base, args: { data: { url: 'ws://127.0.0.1:1/?account=acct1&password=pw&cb=1', n: 7 } }, name: base.name };
    const out = sliceEvents([...real(), leaky], 0, Number.MAX_SAFE_INTEGER);
    const hit = out.find((e) => JSON.stringify(e.args ?? {}).includes('cb=1'))!;
    expect(hit.args).toEqual({ data: { url: `ws://127.0.0.1:1/?account=${REDACTED}&password=${REDACTED}&cb=1`, n: 7 } });
    expect(hit.ts).toBe(base.ts);
    expect(leakProblems(JSON.stringify(out))).toEqual([]);
  });

  it('what the tool writes to be shared (summary.json, summary.md, trace-run.json) holds no credential even when the trace did: a trace whose profile names a url with them', () => {
    const ev = clone(real());
    const node = ev.find((e) => e.name === 'ProfileChunk')!;
    const nodes = (node.args as { data: { cpuProfile: { nodes: Array<{ callFrame: { url: string } }> } } }).data.cpuProfile.nodes;
    const leaky = 'ws://127.0.0.1:3290/index-A1b2C3d4.js?account=acct1&password=pw-one';
    for (const n of nodes) n.callFrame.url = n.callFrame.url === '' ? '' : leaky;
    const s = summarizeTrace(ev);
    const text = JSON.stringify(s) + formatSummaryMd(s);
    expect(text).toContain('index-A1b2C3d4.js?account=REDACTED&password=REDACTED');
    expect(leakProblems(text)).toEqual([]);
    expect(text).not.toContain('pw-one');
  });
});
