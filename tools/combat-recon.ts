/**
 * combat-recon - one live session of a COMBAT perf scenario that answers three questions at once (recon, not a measurement run):
 *
 *   1. where the slow frames (spikes) come from: a CDP Chrome trace (devtools.timeline, v8 GC, the V8 CPU profiler, gpu) of ~25 s mid-fight, a frame log with absolute timestamps
 *      (so a trace event can be matched to a frame), and the frame recorder's GPU timer switched ON and OFF in interleaved arms (the timer is the instrumentation under suspicion);
 *   2. what the ~425 draws are: a raw per-draw dump (pass, scene root, kind, material, program, triangles, renderBufferDirect time) and a per-frame count of GL state calls;
 *   3. how many Object3Ds `updateMatrixWorld` visits per frame, per scene root, and how many of them actually change.
 *
 *   npx tsx tools/combat-recon.ts --scenario ml-density-100-combat [--label L] [--out DIR] [--base-secs 20] [--trace-secs 25] [--ab-cycles 4] [--ab-secs 8] [--census-frames 20] [--attended]
 *                         [--gpu-off-all] [--burn-cycles N --burn-procs M --burn-secs S] [--no-trace]
 *
 * Needs the live stack (perf-lab convention, see CLAUDE.md). Selftest of the page-side scripts' syntax: npx tsx tools/combat-recon.selftest.ts
 *
 * It runs under `runLive` like perf-ablate (live-stack lock, preflight, the scenario's own goto, the combat gate's probe, logged at 5 points: start, after-base, after-trace, after-ab, end) and writes a directory of raw
 * JSON (frames.json, census-draw.json, census-matrix.json, trace.json, session.json); the analysis is done offline from those files.
 * A combat scenario is JUDGED: every probe after the start must read at least COMBAT_MIN_ENGAGED creatures within COMBAT_ENGAGE_M of the character, else the files are still written (session.json
 * carries `combat: { ok, reasons }`) and the exit code is 3, so a standing crowd is never mistaken for a fight.
 * CAVEAT, matrix census: while it is installed Object3D.prototype.updateMatrixWorld is wrapped, which defeats HiddenSubtreeMatrixSkip (the skip tests that the method is the unwrapped base), so
 * hidden top-level roots are walked too. census-matrix.json says so (`skipDefeated: true`, `hiddenRootVisits` per walk, `hiddenRoots`); drop the hidden roots' visits (`roots[i].vis === false`) before reading visits per frame.
 * Exit codes: 0 ok, 3 the teleport never landed, a pin did not hold or the fight was not a fight, 10 preflight skip (the perf-lab convention), 64 usage, 1 an unexpected failure.
 */
import { createWriteStream, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { spawn, type ChildProcess } from 'node:child_process';
import { ablateGameUrl, defaultDeps } from './perf-ablate.ts';
import { installFrameRecorderTask, readFrameRecorderTask } from './lib/perf-frame-recorder.ts';
import { gotoFailureText, needsLocalOnly, type PerfPage, type PerfScenario } from './lib/perf-scenario.ts';
import { CrowdSpawnError, CrowdTargetError, assertLocalCrowdTarget, scenarioOrigin } from './lib/crowd-spawn.ts';
import { COMBAT_ENGAGE_M, COMBAT_MIN_ENGAGED, probeCombat } from './lib/combat-gate.ts';
import { idleOverrideProblem } from './lib/perf-preflight.ts';
import { formatRenderer, readRenderer } from './lib/perf-renderer.ts';
import type { Browser, CDPSession } from 'playwright';

const argv = process.argv.slice(2);
const arg = (k: string, d?: string): string | undefined => { const i = argv.indexOf(k); return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const num = (k: string, d: number): number => { const v = Number(arg(k, String(d))); if (!Number.isFinite(v) || v < 0) { console.error(`bad ${k}`); process.exit(64); } return v; };

const TRACE_CATEGORIES = [
  'toplevel', 'devtools.timeline', 'disabled-by-default-devtools.timeline', 'v8', 'disabled-by-default-v8.gc', 'disabled-by-default-v8.cpu_profiler',
  'blink.user_timing', 'gpu', 'disabled-by-default-gpu.service', 'viz', 'latencyInfo',
];

/** Page task: the frame logger. Wraps FramePhaseTimer.begin (on top of the recorder's wrapper) to log an absolute timestamp and the JS heap per frame, and watches long tasks / long animation frames. */
const INSTALL_LOGGER_JS = `(() => {
  if (window.__recon) return false;
  const ac = window.__ac; const fp = ac.framePhases;
  const R = { begins: [], heap: [], arms: [], longTasks: [], loaf: [], isolated: !!window.crossOriginIsolated };
  const ob = fp.begin;
  fp.begin = function () { R.begins.push(performance.now()); const m = performance.memory; R.heap.push(m ? m.usedJSHeapSize : -1); return ob.apply(this, arguments); };
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) R.longTasks.push([e.startTime, e.duration]); }).observe({ type: 'longtask' }); } catch (e) {}
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) R.loaf.push([e.startTime, e.duration, e.blockingDuration, (e.scripts || []).slice(0, 4).map((s) => [s.invoker, s.duration, s.sourceURL && s.sourceURL.split('/').pop(), s.sourceFunctionName])]); }).observe({ type: 'long-animation-frame' }); } catch (e) {}
  R.arm = (name, extra) => { R.arms.push({ name, t: performance.now(), n: R.begins.length, ...(extra || {}) }); };
  window.__recon = R; return true;
})()`;

const SYNC_MARK_JS = `(() => { const t = performance.now(); performance.mark('recon-sync'); return t; })()`;
const SET_GPU_OFF_JS = (off: boolean): string => `(() => { if (!window.__perfRec) return null; window.__perfRec.gpuOff = ${off}; return window.__perfRec.gpuOff; })()`;
const ARM_JS = (name: string, extra: Record<string, unknown> = {}): string => `(() => { window.__recon.arm(${JSON.stringify(name)}, ${JSON.stringify(extra)}); return performance.now(); })()`;
/** One read of both logs in one evaluate, so the frame <-> begin alignment holds: frames[F-1-k] spans begins[B-2-k]..begins[B-1-k]. */
const readAll = (): string => `(() => { const rec = (${readFrameRecorderTask()}); const R = window.__recon; return { rec, recon: R ? { begins: R.begins, heap: R.heap, arms: R.arms, longTasks: R.longTasks, loaf: R.loaf, isolated: R.isolated, timeOrigin: performance.timeOrigin, now: performance.now() } : null }; })()`;

/** Page task (async): the raw draw census over N frames. Counts every renderBufferDirect (shadow pass included, tagged), times each with performance.now(), counts GL state calls per frame. */
const drawCensusJs = (frames: number): string => `(async () => {
  const ac = window.__ac; const sm = ac.sceneManager; const renderer = sm.renderer; const scene = sm.scene; const gl = renderer.getContext();
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
  const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const saved = []; const wrap = (obj, key, make) => { saved.push({ obj, key, own: own(obj, key), fn: obj[key] }); obj[key] = make(obj[key]); };
  const restore = () => { for (let i = saved.length - 1; i >= 0; i--) { const s = saved[i]; if (s.own) s.obj[s.key] = s.fn; else delete s.obj[s.key]; } saved.length = 0; };
  const rootIdx = new Map(); scene.children.forEach((c, i) => rootIdx.set(c, i));
  const roots = scene.children.map((c, i) => { let desc = 0, meshes = 0, inst = 0; c.traverse((o) => { desc++; if (o.isMesh) { meshes++; if (o.isInstancedMesh) inst++; } });
    return { i, n: c.name || '', t: c.type, cn: c.constructor && c.constructor.name, ch: c.children.length, desc, meshes, inst, vis: c.visible, ud: Object.keys(c.userData || {}).slice(0, 8), udv: Object.fromEntries(Object.entries(c.userData || {}).filter(([, v]) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean').slice(0, 6)) }; });
  const names = []; const nameIdx = new Map(); const nid = (s) => { let i = nameIdx.get(s); if (i === undefined) { i = names.length; names.push(s); nameIdx.set(s, i); } return i; };
  const info = new WeakMap();
  const infoOf = (o) => {
    let v = info.get(o); if (v) return v;
    let r = -1; for (let n = o; n; n = n.parent) { if (n.parent === scene) { const x = rootIdx.get(n); r = x === undefined ? -2 : x; break; } if (!n.parent) { r = -3; } }
    let n = o; while (n && !n.name) n = n.parent;
    const nm = ((n && n.name) || '?').replace(/[0-9a-fx]{6,}/g, '#').replace(/part_\\d+/, 'part');
    const kind = o.isInstancedMesh ? 'I' : o.isSkinnedMesh ? 'K' : o.isBatchedMesh ? 'B' : o.isPoints ? 'P' : o.isLine ? 'L' : o.isSprite ? 'S' : o.isMesh ? 'M' : 'O';
    v = { r, nm: nid(nm), kind, cn: o.constructor && o.constructor.name, ud: Object.keys(o.userData || {}).slice(0, 4).join(',') }; info.set(o, v); return v;
  };
  const ids = new WeakMap(); let nextId = 1; const idOf = (x) => { let i = ids.get(x); if (!i) { i = nextId++; ids.set(x, i); } return i; };
  const GL = ['useProgram','bindTexture','activeTexture','bindVertexArray','bindBuffer','bindBufferBase','bindBufferRange','bindFramebuffer','bindSampler','bufferData','bufferSubData','texImage2D','texSubImage2D','texImage3D','texSubImage3D','compressedTexImage2D',
    'uniform1f','uniform1i','uniform2f','uniform3f','uniform4f','uniform1fv','uniform2fv','uniform3fv','uniform4fv','uniform1iv','uniformMatrix3fv','uniformMatrix4fv','uniformBlockBinding',
    'enable','disable','blendFunc','blendFuncSeparate','blendEquation','blendEquationSeparate','depthMask','depthFunc','cullFace','frontFace','colorMask','viewport','scissor','polygonOffset','stencilFunc','stencilOp','stencilMask',
    'drawElements','drawArrays','drawElementsInstanced','drawArraysInstanced','drawRangeElements','clear','clearBufferfv','readPixels','flush','finish','getError','getParameter','getQueryParameter','clientWaitSync','fenceSync','getSyncParameter',
    'vertexAttribPointer','vertexAttribIPointer','enableVertexAttribArray','disableVertexAttribArray','vertexAttribDivisor','copyBufferSubData','blitFramebuffer','invalidateFramebuffer','drawBuffers','generateMipmap','createTexture','deleteTexture','createBuffer','deleteBuffer','linkProgram','getUniformLocation','getProgramParameter'];
  const frameList = []; let cur = null; let pass = 0; let rdepth = 0; let shadow = 0; let on = false;
  try {
    for (const n of GL) if (typeof gl[n] === 'function') wrap(gl, n, (orig) => function () {
      if (cur) { cur.gl[n] = (cur.gl[n] || 0) + 1; if (n === 'bufferData' || n === 'bufferSubData') { const a = arguments; const sz = n === 'bufferData' ? (typeof a[1] === 'number' ? a[1] : (a[1] && a[1].byteLength) || 0) : (a[2] && a[2].byteLength) || 0; cur.gl.bytesUploaded = (cur.gl.bytesUploaded || 0) + sz; } }
      return orig.apply(this, arguments);
    });
    wrap(renderer, 'render', (orig) => function () {
      const outer = rdepth === 0; rdepth++; if (cur && outer) { pass++; cur.passes.push({ target: renderer.getRenderTarget() ? 'RT' : 'canvas', scene: String((arguments[0] && (arguments[0].name || arguments[0].type)) || '?'), t0: performance.now(), d0: cur.draws.length }); }
      try { return orig.apply(this, arguments); } finally { rdepth--; if (cur && outer) { const p = cur.passes[cur.passes.length - 1]; p.ms = performance.now() - p.t0; p.d1 = cur.draws.length; } }
    });
    const smap = renderer.shadowMap;
    if (smap && typeof smap.render === 'function') wrap(smap, 'render', (orig) => function (lights) {
      const real = lights && lights.length > 0 && smap.enabled !== false; if (real) shadow++;
      const t = performance.now();
      try { return orig.apply(this, arguments); } finally { if (real) { shadow--; if (cur) cur.shadowMs = (cur.shadowMs || 0) + (performance.now() - t); } }
    });
    wrap(renderer, 'renderBufferDirect', (orig) => function (camera, sc, geometry, material, object, group) {
      if (!cur) return orig.apply(this, arguments);
      const t = performance.now(); const r = orig.apply(this, arguments); const dt = performance.now() - t;
      const v = infoOf(object);
      let cnt = group ? group.count : (geometry.index ? geometry.index.count : (geometry.attributes.position ? geometry.attributes.position.count : 0));
      if (geometry.drawRange && Number.isFinite(geometry.drawRange.count)) cnt = Math.min(cnt, geometry.drawRange.count);
      const inst = object.isInstancedMesh ? object.count : (geometry.isInstancedBufferGeometry ? geometry.instanceCount : 1);
      let prog = -1, pname = ''; try { const p = renderer.properties.get(material); if (p && p.currentProgram) { prog = p.currentProgram.id; pname = p.currentProgram.name || ''; } } catch (e) {}
      const mat = Array.isArray(material) ? material[0] : material;
      const bl = mat.blending === 2 ? 'a' : mat.transparent ? 't' : mat.alphaTest > 0 ? 'k' : 'o';
      cur.draws.push([shadow > 0 ? 'S' : pass, v.r, v.kind, v.nm, idOf(material), idOf(geometry), prog, Math.round((cnt / 3) * inst), inst, bl, Math.round(dt * 1000) / 1000, pname, v.cn, v.ud, mat.depthWrite ? 1 : 0, mat.side, mat.name || '', mat.type, (geometry.attributes && geometry.attributes.position ? geometry.attributes.position.count : 0), geometry.name || '', object.visible ? 1 : 0, mat.opacity === undefined ? -1 : mat.opacity]);
      return r;
    });
    wrap(sm, 'render', (orig) => function () {
      if (!on || cur) return orig.apply(this, arguments);
      cur = { draws: [], passes: [], gl: {}, t0: performance.now() }; pass = 0;
      try { return orig.apply(this, arguments); } finally { cur.ms = performance.now() - cur.t0; frameList.push(cur); cur = null; }
    });
    await nextFrame(); on = true;
    for (let guard = 0; guard < 4000 && frameList.length < ${frames}; guard++) await nextFrame();
    on = false;
  } finally { restore(); }
  return { frames: frameList, roots, names, isolated: !!window.crossOriginIsolated };
})()`;

/** Page task (async): updateMatrixWorld visits over N frames, per walk (a top-level call) and per scene root: visits, world matrices recomputed (needsUpdate or forced), local matrices composed (matrixAutoUpdate), and matrices that actually changed. */
const matrixCensusJs = (frames: number): string => `(async () => {
  const ac = window.__ac; const sm = ac.sceneManager; const scene = sm.scene;
  const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
  let proto = Object.getPrototypeOf(scene); while (proto && !Object.prototype.hasOwnProperty.call(proto, 'updateMatrixWorld')) proto = Object.getPrototypeOf(proto);
  if (!proto) throw new Error('no Object3D.prototype.updateMatrixWorld found');
  const rootIdx = new Map(); scene.children.forEach((c, i) => rootIdx.set(c, i));
  const roots = scene.children.map((c, i) => { let desc = 0; c.traverse(() => { desc++; }); return { i, n: c.name || '', t: c.type, cn: c.constructor && c.constructor.name, ch: c.children.length, desc, vis: c.visible, auto: c.matrixAutoUpdate, wauto: c.matrixWorldAutoUpdate, ud: Object.keys(c.userData || {}).slice(0, 8) }; });
  let sceneTotal = 0; scene.traverse(() => { sceneTotal++; });
  const orig = proto.updateMatrixWorld; const walks = []; let walk = null; let depth = 0; let curRoot = -1; let curHidden = false; let frameNo = 0; let rdepth = 0;
  const tmp = new Float64Array(16); const samples = []; let f0 = 1e9;
  const sceneOwn = Object.prototype.hasOwnProperty.call(scene, 'updateMatrixWorld');
  const rr = sm.renderer; const rOwn = Object.prototype.hasOwnProperty.call(rr, 'render'); const rFn = rr.render;
  rr.render = function () { rdepth++; try { return rFn.apply(this, arguments); } finally { rdepth--; } };
  const fp = ac.framePhases; const bOwn = Object.prototype.hasOwnProperty.call(fp, 'begin'); const bFn = fp.begin;
  fp.begin = function () { frameNo++; return bFn.apply(this, arguments); };
  proto.updateMatrixWorld = function (force) {
    depth++;
    if (depth === 1) { curHidden = false; walk = { f: frameNo, scene: this === scene, name: this === scene ? 'scene' : (this.name || this.type || '?'), inRender: rdepth > 0, t0: performance.now(), v: 0, rc: 0, comp: 0, ch: 0, big: 0, nan: 0, hiddenRootVisits: 0, byRoot: {} }; walks.push(walk); }
    else if (depth === 2 && walk.scene) { const x = rootIdx.get(this); curRoot = x === undefined ? -2 : x; curHidden = this.visible === false; }
    const w = walk;
    const need = this.matrixWorldNeedsUpdate; const auto = this.matrixAutoUpdate; const e = this.matrixWorld.elements;
    for (let i = 0; i < 16; i++) tmp[i] = e[i];
    try { return orig.apply(this, arguments); }
    finally {
      let ch = 0, big = 0, nan = 0, maxd = 0; for (let i = 0; i < 16; i++) if (tmp[i] !== e[i]) { ch = 1; if (e[i] !== e[i] || tmp[i] !== tmp[i]) nan = 1; else { const dd = Math.abs(tmp[i] - e[i]); if (dd > 1e-3) big = 1; if (dd > maxd) maxd = dd; } }
      if (ch && samples.length < 80 && depth <= 2 && (frameNo - f0) === 2) samples.push({ n: this.name || this.type, p: this.parent && (this.parent.name || this.parent.type), maxd, need, auto, force: force === true, depth, par: this.parent ? this.parent.matrixWorldNeedsUpdate : null });
      const key = depth === 1 ? -9 : (walk.scene ? curRoot : -4);
      const b = w.byRoot[key] || (w.byRoot[key] = [0, 0, 0, 0, 0, 0]);
      b[0]++; w.v++; if (depth > 1 && walk.scene && curHidden) w.hiddenRootVisits++; if (need || force === true) { b[1]++; w.rc++; } if (auto) { b[2]++; w.comp++; } if (ch) { b[3]++; w.ch++; } if (big) { b[4]++; w.big = (w.big || 0) + 1; } if (nan) { b[5]++; w.nan = (w.nan || 0) + 1; }
      if (depth === 1) w.ms = performance.now() - w.t0;
      depth--;
    }
  };
  try {
    await nextFrame(); f0 = frameNo; walks.length = 0;
    for (let guard = 0; guard < 4000 && frameNo - f0 < ${frames}; guard++) await nextFrame();
  } finally {
    proto.updateMatrixWorld = orig;
    if (bOwn) fp.begin = bFn; else delete fp.begin;
    if (rOwn) rr.render = rFn; else delete rr.render;
  }
  return { skipDefeated: true, note: 'the census wraps Object3D.prototype.updateMatrixWorld, which defeats HiddenSubtreeMatrixSkip: hidden top-level roots (roots[i].vis === false) are walked here and are not in a normal run; subtract hiddenRootVisits or drop those roots from byRoot', hiddenRoots: roots.filter((r) => r.vis === false).map((r) => r.i), walks, roots, samples, sceneTotal, frames: frameNo, isolated: !!window.crossOriginIsolated, sceneOwnUMW: sceneOwn };
})()`;

/** The page-side scripts, for the syntax check in tools/combat-recon.selftest.ts (new vm.Script over each). */
export const pageScripts = (): Record<string, string> => ({ logger: INSTALL_LOGGER_JS, sync: SYNC_MARK_JS, readAll: readAll(), draw: drawCensusJs(3), matrix: matrixCensusJs(3) });

/** The fight verdict over the session's probes: every probe after 'start' must have at least COMBAT_MIN_ENGAGED members within COMBAT_ENGAGE_M (the probes were read with that range). Pure. */
export function judgeProbes(probes: ReadonlyArray<{ tag?: string; engaged?: number; members?: number }>, minEngaged: number = COMBAT_MIN_ENGAGED): { ok: boolean; reasons: string[] } {
  const later = probes.filter((p) => p.tag !== 'start');
  const reasons: string[] = [];
  if (later.length === 0) reasons.push('no probe after the start');
  for (const p of later) if ((p.engaged ?? 0) < minEngaged) reasons.push(`probe ${p.tag}: ${p.engaged ?? 0} creature(s) within ${COMBAT_ENGAGE_M} m of the character (need ${minEngaged}); members ${p.members ?? 0}`);
  return { ok: reasons.length === 0, reasons };
}

async function collectTrace(bs: CDPSession, file: string): Promise<{ bytes: number }> {
  const done = new Promise<{ stream?: string }>((res) => (bs as unknown as { once(e: string, f: (x: { stream?: string }) => void): void }).once('Tracing.tracingComplete', res));
  await (bs as unknown as { send(m: string, p?: unknown): Promise<unknown> }).send('Tracing.end');
  const { stream } = await done;
  if (!stream) throw new Error('Tracing.tracingComplete carried no stream handle');
  const ws = createWriteStream(file); let bytes = 0;
  for (;;) {
    const r = (await (bs as unknown as { send(m: string, p?: unknown): Promise<{ data: string; base64Encoded?: boolean; eof: boolean }> }).send('IO.read', { handle: stream, size: 4 * 1024 * 1024 }));
    const buf = r.base64Encoded ? Buffer.from(r.data, 'base64') : Buffer.from(r.data, 'utf8'); bytes += buf.length;
    if (!ws.write(buf)) await once(ws, 'drain');
    if (r.eof) break;
  }
  await (bs as unknown as { send(m: string, p?: unknown): Promise<unknown> }).send('IO.close', { handle: stream });
  ws.end(); await once(ws, 'finish');
  return { bytes };
}

async function main(): Promise<number> {
  const scn = arg('--scenario');
  if (!scn) { console.error('usage: combat-recon --scenario <name> [--label L] [--out DIR] [--base-secs 20] [--trace-secs 25] [--ab-cycles 4] [--ab-secs 8] [--census-frames 20] [--attended] [--gpu-off-all] [--burn-cycles N --burn-procs M --burn-secs S] [--no-trace]'); return 64; }
  const label = arg('--label', `recon-${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`) as string;
  const out = resolve(arg('--out', join(homedir(), 'perf-lab', 'tmp', 'combat-recon', label)) as string);
  mkdirSync(out, { recursive: true });
  const baseSecs = num('--base-secs', 20), traceSecs = num('--trace-secs', 25), abCycles = num('--ab-cycles', 4), abSecs = num('--ab-secs', 8), censusFrames = num('--census-frames', 20);
  const attended = argv.includes('--attended');
  if (!attended) { const bad = idleOverrideProblem(); if (bad) { console.error(`[combat-recon] ${bad}`); return 64; } }
  const gpuOffAll = argv.includes('--gpu-off-all'); // the frame recorder's GPU timer off for the whole session (a second run of the interleaved A/B)
  const burnCycles = num('--burn-cycles', 0), burnProcs = num('--burn-procs', 12), burnSecs = num('--burn-secs', 8); // CPU contention A/B: idle arm, then an arm with N busy node processes
  const traceFirst = !argv.includes('--no-trace');
  const log = (s: string): void => { console.error(s); };
  const deps = defaultDeps(log, { argv, attended });
  let s: PerfScenario;
  try { s = deps.loadScenario(scn); } catch (e) { log(`[combat-recon] ${(e as Error).message}`); return 64; }
  const combat = s.population?.combat === true;
  return deps.runLive(async (pre) => {
    const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
    const url = await ablateGameUrl(s.pins);
    if (needsLocalOnly(s)) assertLocalCrowdTarget(url);
    let browser: Browser | null = null; let page: PerfPage | null = null;
    try {
      const w = await enterWorld({ url, role: 'perf', needsStaff: true, timing: true, viewport: { width: 1568, height: 775 }, ...sessionArgs() });
      browser = w.browser; closeOwnPageWithBrowser(w.browser, w.page);
      const pg = w.page; page = { evaluate: (js: string) => pg.evaluate(js), waitForTimeout: (ms: number) => pg.waitForTimeout(ms) };
      const rendererRec = await readRenderer(page);
      log(`[combat-recon] renderer ${formatRenderer(rendererRec)}`);
      if (rendererRec.software) { log('[combat-recon] software rasteriser: refused'); return 3; }
      let went;
      try { went = await deps.goto(page, s); } catch (e) { if (e instanceof CrowdSpawnError) { log(`[combat-recon] spawn failed: ${e.message}`); return 3; } throw e; }
      if (!went.arrived || !went.report) { log(`[combat-recon] ${gotoFailureText(went)}`); return 3; }
      if (!went.report.held) { log('[combat-recon] a pin did not hold'); return 3; }
      const crowd0 = deps.crowdSnapshot ? await deps.crowdSnapshot(page, s) : null;
      log(`[combat-recon] crowd ${crowd0 ? crowd0.members.length : 0} members${crowd0?.planned !== undefined ? ` of ${crowd0.planned} planned` : ''}`);
      const probe = async (tag: string): Promise<unknown> => {
        const snap = deps.crowdSnapshot ? await deps.crowdSnapshot(page as PerfPage, s) : null;
        const p = combat ? probeCombat(snap, { wx: scenarioOrigin(s).wx, wz: scenarioOrigin(s).wz }, COMBAT_ENGAGE_M) : { members: snap?.members.length ?? 0 };
        log(`[combat-recon] probe ${tag}: ${JSON.stringify(p)}`); return { tag, at: new Date().toISOString(), ...(p as object) };
      };
      await page.evaluate(installFrameRecorderTask());
      await page.evaluate(INSTALL_LOGGER_JS);
      const probes: unknown[] = [await probe('start')];
      await page.waitForTimeout(3000);
      const phaseLog: Array<Record<string, unknown>> = [];
      const arm = async (name: string, secs: number, extra: Record<string, unknown> = {}): Promise<void> => {
        const t = (await page!.evaluate(ARM_JS(name, extra))) as number;
        phaseLog.push({ name, secs, wall: new Date().toISOString(), pageT: t, ...extra });
        log(`[combat-recon] arm ${name} ${secs}s`);
        await page!.waitForTimeout(secs * 1000);
      };
      if (gpuOffAll) await page.evaluate(SET_GPU_OFF_JS(true));
      const gtag = gpuOffAll ? 'gpuoff' : 'gpuon';
      // 1. base, no trace
      await arm(`base-${gtag}`, baseSecs, { gpuOff: gpuOffAll }); probes.push(await probe('after-base'));
      // 2. trace
      let syncT = 0; let syncWall = 0;
      if (traceFirst && traceSecs > 0) {
        const bs = await (browser as Browser).newBrowserCDPSession();
        const bsx = bs as unknown as { send(m: string, p?: unknown): Promise<unknown>; detach(): Promise<void> };
        await bsx.send('Tracing.start', { transferMode: 'ReturnAsStream', streamFormat: 'json', traceConfig: { recordMode: 'recordAsMuchAsPossible', includedCategories: TRACE_CATEGORIES } });
        let ended = false;
        try {
          syncT = (await page.evaluate(SYNC_MARK_JS)) as number; syncWall = Date.now();
          await arm(`trace-${gtag}`, traceSecs, { gpuOff: gpuOffAll });
          ended = true;
          const tr = await collectTrace(bs, join(out, 'trace.json'));
          log(`[combat-recon] trace written (${(tr.bytes / 1e6).toFixed(1)} MB)`);
        } finally {
          if (!ended) await bsx.send('Tracing.end').catch(() => undefined);
          await bsx.detach().catch(() => undefined);
        }
        probes.push(await probe('after-trace'));
      }
      // 3. GPU timer A/B, interleaved: off, on, off, on ... (skipped when the whole session has the timer off)
      if (!gpuOffAll) for (let c = 0; c < abCycles; c++) {
        await page.evaluate(SET_GPU_OFF_JS(true)); await arm(`ab-gpuoff-${c}`, abSecs, { gpuOff: true });
        await page.evaluate(SET_GPU_OFF_JS(false)); await arm(`ab-gpuon-${c}`, abSecs, { gpuOff: false });
      }
      // 3b. CPU contention A/B: an idle arm, then an arm with busy node processes on the host (competing for cores, SMT siblings and cache with the browser)
      for (let c = 0; c < burnCycles; c++) {
        await arm(`burn-idle-${c}`, burnSecs, { burn: 0 });
        const kids: ChildProcess[] = [];
        for (let i = 0; i < burnProcs; i++) kids.push(spawn(process.execPath, ['-e', `const e=Date.now()+${(burnSecs + 3) * 1000};while(Date.now()<e){}`], { stdio: 'ignore' }));
        try { await arm(`burn-on-${c}`, burnSecs, { burn: burnProcs }); } finally { for (const k of kids) { try { k.kill('SIGKILL'); } catch { /* already gone */ } } }
      }
      probes.push(await probe('after-ab'));
      // read the frame logs before the census (the census frames are never analysed as timing)
      await page.evaluate(ARM_JS('end-of-timing'));
      const all = (await page.evaluate(readAll())) as unknown;
      writeFileSync(join(out, 'frames.json'), JSON.stringify(all) + '\n');
      // 4. censuses (instrumented: their frame times are NOT measurements)
      await page.evaluate(ARM_JS('census-draw'));
      const dc = await page.evaluate(drawCensusJs(censusFrames));
      writeFileSync(join(out, 'census-draw.json'), JSON.stringify(dc) + '\n');
      log('[combat-recon] draw census written');
      await page.waitForTimeout(1500);
      await page.evaluate(ARM_JS('census-matrix'));
      const mc = await page.evaluate(matrixCensusJs(censusFrames));
      writeFileSync(join(out, 'census-matrix.json'), JSON.stringify(mc) + '\n');
      log('[combat-recon] matrix census written');
      probes.push(await probe('end'));
      const verdict = combat ? judgeProbes(probes as Array<{ tag?: string; engaged?: number; members?: number }>) : { ok: true, reasons: [] as string[] };
      writeFileSync(join(out, 'session.json'), JSON.stringify({ label, combat: { judged: combat, ...verdict }, scenario: s.name, at: new Date().toISOString(), renderer: rendererRec, preflight: pre, options: { baseSecs, traceSecs, abCycles, abSecs, censusFrames, gpuOffAll, burnCycles, burnProcs, burnSecs }, traceSync: { pageT: syncT, wall: syncWall }, phases: phaseLog, probes, categories: TRACE_CATEGORIES }, null, 1) + '\n');
      if (!verdict.ok) { for (const r of verdict.reasons) log(`[combat-recon] NOT A FIGHT: ${r}`); return 3; }
      return 0;
    } catch (e) {
      if (e instanceof CrowdTargetError) { log(`[combat-recon] refused: ${e.message}`); return 3; }
      throw e;
    } finally {
      try { if (page && deps.cleanup) await deps.cleanup(page, s).catch((e: unknown) => log(`[combat-recon] crowd cleanup failed: ${(e as Error).message}`)); } finally {
        try { await browser?.close(); } finally { await deps.closeOwnPages(); }
      }
    }
  });
}

if (process.argv[1] && /combat-recon\.ts$/.test(process.argv[1])) {
  main().then(async (code) => { const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts'); await exitAfterClosingOwnPages(code); }, (e: unknown) => { console.error(`[combat-recon] ${(e as Error).stack ?? String(e)}`); process.exit(1); });
}
