/**
 * A chunk task (tools/lib/acgl2-ab-lib.ts chunkTaskJs) and the GPU read task, run in node:vm over a fake page. The same shape as the runChunk of verify-acgl2-reference.ts, extended with the
 * pieces the chain-tax tests need: acgl2 knobs, a post chain report, a fake EXT_disjoint_timer_query_webgl2 that records every call, and a loop that can throw.
 */
import { runInNewContext } from 'node:vm';

export interface FakeTimer { calls: string[]; created: number; deleted: number; disjoint: boolean; available: boolean }

export interface ChunkVmOptions {
  knobs?: Record<string, unknown> | null;
  timer?: boolean;
  loopThrows?: boolean;
  /** With loopThrows: the loop call (1-based) that throws; default the first. */
  throwAt?: number;
  /** `info().frames` the fake chain starts at, and how many it adds per loop call (0 = the chain never ran). */
  chainFramesPerLoop?: number;
  poseBlend?: { value: boolean };
  /** A fake `__ac.acgl2.gpuPass`: `enable` answers `enables` (default true) and every call lands in `log`. Absent: the page has no gpuPass. */
  gpuPass?: { enables?: boolean; log: string[] };
  post?: { inline: boolean; stages: string[]; format: string | null; depthTexture: boolean; lastPasses: number };
}

export function makePage(o: ChunkVmOptions = {}): { win: Record<string, any>; timer: FakeTimer; knobs: Record<string, any> | null; calls: string[] } {
  const win: Record<string, any> = {};
  const calls: string[] = [];
  const timer: FakeTimer = { calls: [], created: 0, deleted: 0, disjoint: false, available: true };
  const ext = { TIME_ELAPSED_EXT: 1, GPU_DISJOINT_EXT: 2 };
  let q = 0;
  const gl: Record<string, any> = {
    drawingBufferWidth: 4, drawingBufferHeight: 2, RGBA: 1, UNSIGNED_BYTE: 2, QUERY_RESULT: 3, QUERY_RESULT_AVAILABLE: 4,
    finish() { timer.calls.push('finish'); }, flush() { timer.calls.push('flush'); }, readPixels() { /* */ },
    getExtension: (n: string) => (o.timer && n === 'EXT_disjoint_timer_query_webgl2' ? ext : null),
    createQuery: () => { timer.created++; return { id: ++q }; },
    beginQuery() { timer.calls.push('begin'); }, endQuery() { timer.calls.push('end'); },
    deleteQuery() { timer.deleted++; },
    getParameter: (p: number) => (p === ext.GPU_DISJOINT_EXT ? timer.disjoint : 0),
    getQueryParameter: (_q: unknown, p: number) => (p === 4 ? timer.available : 2_000_000),
  };
  const knobs = o.knobs === undefined ? { post: 'orig', stopAfter: 'main', gpuProbe: 'x' } : o.knobs;
  let frames = 10;
  const post = o.post ?? { inline: false, stages: ['grade'], format: 'rgba16f', depthTexture: true, lastPasses: 2 };
  const sm: Record<string, any> = { renderer: { getContext: () => gl, info: { render: { calls: 1, triangles: 2 }, programs: [] } }, cameraRecord: { view: new Float64Array(16), projection: new Float64Array(16), pos: new Float64Array(3), viewProj: new Float64Array(16) }, render() { /* */ } };
  win.__twin = { loop: () => { calls.push(`loop post=${knobs ? String(knobs.post) : '-'}`); if (o.loopThrows && calls.length >= (o.throwAt ?? 1)) throw new Error('loop failed'); frames += o.chainFramesPerLoop ?? 1; } };
  const pose = o.poseBlend ?? { value: false };
  win.__ac = { sceneManager: sm, acgl2: { knobs, debugInstance: () => ({ post: { info: () => ({ frames, lastPasses: post.lastPasses, format: post.format, stages: post.stages, depthTexture: post.depthTexture, active: true, samples: 4, width: 4, height: 2 }), gradeInline: () => post.inline } }) } };
  if (knobs === null) win.__ac.acgl2 = { debugInstance: win.__ac.acgl2.debugInstance };
  if (o.gpuPass) {
    const gp = o.gpuPass;
    win.__ac.acgl2.gpuPass = { enable: (on: boolean) => { gp.log.push(`enable(${on})`); return on ? gp.enables !== false : false; }, drain: () => { gp.log.push('drain'); return []; }, stats: () => ({ why: 'fake timer unavailable' }) };
  }
  win.acDebug = { setPoseBlend: (v?: boolean) => { if (v !== undefined) pose.value = v; return pose.value; } };
  let tick = 0;
  win.performance = { now: () => 1000 + tick++ };
  win.requestAnimationFrame = () => 0;
  win.window = win;
  win.setTimeout = (f: () => void) => { f(); return 0; };
  return { win, timer, knobs, calls };
}

export function runInPage(js: string, win: Record<string, any>): any {
  const M = Object.create(Math) as Math;
  return runInNewContext(js, { ...win, Uint8Array, String, Object, JSON, Math: M, Date: { now: () => 5 }, Promise, setTimeout: win.setTimeout, performance: win.performance });
}
