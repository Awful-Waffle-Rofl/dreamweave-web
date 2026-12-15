/**
 * WebGL call census instrument (a page task, like the ablation catalog's in tools/lib/ablations.ts).
 *
 * `glCensusTask(frames)` answers a JS source string for an async page expression. Evaluated in the game page it wraps the methods of the renderer's
 * WebGL2RenderingContext (`window.__ac.sceneManager.renderer.getContext()`) with counting forwarders, records `frames` requestAnimationFrame-bounded
 * frames, then puts every wrapped method back EXACTLY (own-ness and identity), also when the recording throws. It answers a `GlCensusResult`.
 *

 * Every call is counted under the bucket that is current when it happens (three buckets). acgl2 is the only world renderer and draws server objects from the object records
 * it is fed, in the SAME draw lists as the landscape and the statics, so a draw call cannot be told by its GL arguments; the census attributes by the draw list instead. It wraps
 * the executor (`__ac.acgl2.debugInstance().executor.execute`, called per list with a record range) and runs each maximal run of records of one kind as its own `execute` call, so the
 * bucket is current for exactly that run's calls (its pipeline and texture-array state changes, uniforms and draw calls). A record is an OBJECT record when its part row is in the
 * dynamic band (`world.dynCap`: rows [0, dynCap) are the server objects, held items and default-animation statics the host poses per frame) and its pipeline is a mesh or cell one
 * (the land pipeline's "part" is a block index and the punch pipeline's parts are building rows). The three buckets:
 *   - `objects`: the executor runs for object records outside the shadow pass (the band also holds default-animation statics, which cannot be told from server objects here);
 *   - `shadow`:  everything inside `Acgl2.drawShadowCasters` (the caster pass), whatever record is drawn;
 *   - `frame`:   everything else (the frame's own state, the sky, terrain, scenery, statics, particles, UI).
 * Methods of the WEBGL_multi_draw family of extension objects (a multi-draw run goes through them, not through the context) are wrapped with the same records and restored the same way;
 * `extensionsWrapped` names the extensions that were present. Attribution never changes what is drawn: the split only issues the same records as consecutive executor calls (the state cache
 * drops the repeated state; a multi-draw run is cut at a bucket boundary, so a split frame can hold one more multi-draw call than an unsplit one: the census is context, never cost).
 *
 * Counts are context, never cost (docs/perf-lab.md section 1): they explain what a CPU profile's submit time was spent on, nothing more.
 */

import { PIPE_LAND, PIPE_PUNCH } from '../../packages/acgl2/src/draw/Pipelines.js';
import { REC_INTS, REC_PART, REC_PIPELINE } from '../../packages/acgl2/src/draw/Executor.js';

/** The two buckets, in output order. */
export const GL_BUCKETS = ['objects', 'frame', 'shadow'] as const;
export type GlBucket = typeof GL_BUCKETS[number];

/** Group names, in output order. Every method lands in exactly one (`other` for the rest). */
export const GL_GROUPS = ['draws', 'programs', 'uniforms', 'textures', 'vaos', 'buffers', 'state', 'other'] as const;
export type GlGroup = typeof GL_GROUPS[number];

/** Group regexes, as sources, first match wins; shared by the page task and the tests. */
export const GL_GROUP_SOURCES: ReadonlyArray<readonly [GlGroup, string]> = [
  ['draws', '^(draw(Elements|Arrays|RangeElements)\\w*|multiDraw\\w*)$'],
  ['programs', '^useProgram$'],
  ['uniforms', '^uniform(Matrix)?\\d'],
  ['textures', '^(bindTexture|activeTexture)$'],
  ['vaos', '^bindVertexArray$'],
  ['buffers', '^(bindBuffer|bindBufferBase|bindBufferRange|bufferData|bufferSubData|copyBufferSubData)$'],
  ['state', '^(enable|disable|depthFunc|depthMask|depthRange|blendFunc|blendFuncSeparate|blendEquation|blendEquationSeparate|blendColor|colorMask|cullFace|frontFace|polygonOffset|scissor|viewport|stencilFunc|stencilFuncSeparate|stencilOp|stencilOpSeparate|stencilMask|stencilMaskSeparate|lineWidth|sampleCoverage|pixelStorei|clearColor|clearDepth|clearStencil)$'],
];

/** Methods a three.js frame is expected to call; the ones the context lacks are listed in `missing` (a lacking method never throws). */
export const GL_EXPECTED_METHODS: readonly string[] = [
  'drawElements', 'drawArrays', 'drawElementsInstanced', 'drawArraysInstanced', 'useProgram', 'bindTexture', 'activeTexture', 'bindVertexArray',
  'bindBuffer', 'uniform1f', 'uniform1i', 'uniformMatrix4fv', 'enable', 'disable', 'depthFunc', 'blendFunc',
];

export interface GlCounts { objects: number; frame: number; shadow: number }

/**
 * Extension objects whose methods submit draws (three calls them on the extension object, not on the context). Only extensions three itself asks for:
 * getExtension enables an extension, and the census must not turn on one the game does not use.
 */
export const GL_DRAW_EXTENSIONS: readonly string[] = ['WEBGL_multi_draw'];

export interface GlCensusResult {
  frames: number;
  /** Outermost renderer.render calls seen while recording (0 when render could not be wrapped). */
  renderCalls: number;
  /** Methods wrapped: the context's and the draw extensions'. */
  wrapped: number;
  /** GL_EXPECTED_METHODS the context does not have. */
  missing: string[];
  /** The GL_DRAW_EXTENSIONS the context answered (their methods are counted); empty on a context without them. */
  extensionsWrapped: string[];
  attribution: {
    /** The executor was wrapped (false: no acgl2 instance on the page, every call is in `frame`, and the split says nothing). */
    executor: boolean;
    /** The dynamic band's size (`world.dynCap`): a record whose part row is below it, on a mesh or cell pipeline, is an object record. */
    dynCap: number;
    /** `drawShadowCasters` was wrapped (false: no `shadow` bucket). */
    shadow: boolean;
    /** Executor records per bucket over the recording (`objects` = object records, `frame` = the rest, `shadow` = the caster pass's). */
    records: GlCounts;
  };
  /** Total calls over all recorded frames, per method and bucket. */
  methods: Record<string, GlCounts>;
  /** Total calls over all recorded frames, per group and bucket. */
  groups: Record<GlGroup, GlCounts>;
  /** Per recorded frame: all calls, and the draws, in total and under `objects`. */
  series: { total: number[]; objects: number[]; draws: number[]; drawsObjects: number[]; drawsShadow: number[] };
}

/** `frames` is the number of frames to record; it is clamped to at least 1. */
export function glCensusTask(frames: number, opts: { timeoutMs?: number } = {}): string {
  const n = Math.max(1, Math.floor(frames));
  // A hidden or throttled window stops requestAnimationFrame; the timeout makes the recording end (and restore) anyway.
  const timeoutMs = opts.timeoutMs ?? Math.max(15000, n * 250);
  return `(async () => {
  const GROUPS = ${JSON.stringify(GL_GROUP_SOURCES)}.map((g) => [g[0], new RegExp(g[1])]);
  const GROUP_NAMES = ${JSON.stringify(GL_GROUPS)};
  const REC = ${REC_INTS}, REC_PIPE = ${REC_PIPELINE}, REC_PART = ${REC_PART}, PIPE_LAND = ${PIPE_LAND}, PIPE_PUNCH = ${PIPE_PUNCH};
  const EXPECTED = ${JSON.stringify(GL_EXPECTED_METHODS)};
  const DRAW_EXTENSIONS = ${JSON.stringify(GL_DRAW_EXTENSIONS)};
  const FRAMES = ${n};
  const TIMEOUT_MS = ${timeoutMs};
  const ac = window.__ac;
  if (!ac || !ac.sceneManager || !ac.sceneManager.renderer) throw new Error('gl census: window.__ac.sceneManager.renderer is missing');
  if (window.__glCensusActive) throw new Error('gl census: a census is already installed in this page');
  const renderer = ac.sceneManager.renderer;
  const gl = typeof renderer.getContext === 'function' ? renderer.getContext() : null;
  if (!gl) throw new Error('gl census: the renderer has no WebGL context');
  const raf = (typeof requestAnimationFrame === 'function') ? requestAnimationFrame : window.requestAnimationFrame.bind(window);

  // ---- state
  let cur = 1;                       // 0 = objects, 1 = frame, 2 = shadow
  let shadowDepth = 0;
  const recs = [0, 0, 0];            // executor records per bucket over the recording
  const counts = Object.create(null); // method -> [objects, frame] this frame
  const sums = Object.create(null);   // method -> [objects, frame] over the recording
  const groupOf = (name) => { for (const g of GROUPS) if (g[1].test(name)) return g[0]; return 'other'; };
  const groupOfName = Object.create(null);
  let renderDepth = 0, renderCalls = 0;

  // ---- install records (restored in the finally below)
  const installed = [];
  const install = (obj, key, make) => {
    const own = Object.prototype.hasOwnProperty.call(obj, key);
    const desc = own ? Object.getOwnPropertyDescriptor(obj, key) : null;
    const orig = obj[key];
    installed.push({ obj, key, own, desc });
    Object.defineProperty(obj, key, { value: make(orig), configurable: true, writable: true, enumerable: true });
  };

  // Function-valued data properties along an object's prototype chain (no accessor is read).
  const methodNames = (target) => {
    const out = []; const seen = new Set(); let o = target;
    while (o && o !== Object.prototype) {
      for (const k of Object.getOwnPropertyNames(o)) {
        if (k === 'constructor' || seen.has(k)) continue;
        seen.add(k);
        const d = Object.getOwnPropertyDescriptor(o, k);
        if (d && typeof d.value === 'function') out.push(k);
      }
      o = Object.getPrototypeOf(o);
    }
    return out;
  };
  const names = methodNames(gl);
  // The draw extensions, fetched BEFORE the context is wrapped (so the lookup is not counted). three holds these same per-context objects.
  const extensions = [];
  if (typeof gl.getExtension === 'function') {
    for (const en of DRAW_EXTENSIONS) {
      let ext = null; try { ext = gl.getExtension(en); } catch (e) { ext = null; }
      if (ext && typeof ext === 'object') extensions.push([en, ext]);
    }
  }
  const missing = EXPECTED.filter((k) => typeof gl[k] !== 'function');

  // The acgl2 instance (the host's debug handle): its executor runs every draw list, and its world says where the dynamic band ends.
  const h2 = ac.acgl2;
  const inst = h2 && typeof h2.debugInstance === 'function' ? h2.debugInstance() : null;
  const exec = inst && inst.executor && typeof inst.executor.execute === 'function' ? inst.executor : null;
  const dynCap = inst && inst.world && typeof inst.world.dynCap === 'number' ? inst.world.dynCap : 0;

  let result = null;
  window.__glCensusActive = true;
  try {
    let wrappedCount = 0;
    const wrapMethod = (target, name) => {
      wrappedCount++;
      groupOfName[name] = groupOf(name);
      install(target, name, (orig) => function () {
        let c = counts[name]; if (c === undefined) c = counts[name] = [0, 0, 0];
        c[cur]++;
        return orig.apply(this, arguments);
      });
    };
    for (const name of names) wrapMethod(gl, name);
    const extensionsWrapped = [];
    for (const e of extensions) { extensionsWrapped.push(e[0]); for (const name of methodNames(e[1])) wrapMethod(e[1], name); }
    let attributing = false;
    if (exec && dynCap > 0) {
      attributing = true;
      install(exec, 'execute', (orig) => function (list, recordCount, ctx, first) {
        const from = first === undefined ? 0 : first;
        // Inside the caster pass every record is shadow: run the list as it is.
        if (shadowDepth > 0) { recs[2] += Math.max(0, recordCount - from); return orig.apply(this, arguments); }
        const kindOf = (i) => { const o = i * REC; const pl = list[o + REC_PIPE]; return (list[o + REC_PART] < dynCap && pl !== PIPE_LAND && pl !== PIPE_PUNCH) ? 0 : 1; };
        let last = null; const tot = { records: 0, drawCalls: 0, coalescedRuns: 0, multiRuns: 0, multiFallback: false }; let ran = false;
        let i = from;
        while (i < recordCount) {
          const k = kindOf(i); let j = i + 1;
          while (j < recordCount && kindOf(j) === k) j++;
          const prev = cur; cur = k; recs[k] += j - i;
          try { last = orig.call(this, list, j, ctx, i); ran = true; } finally { cur = prev; }
          if (last) { tot.records += last.records || 0; tot.drawCalls += last.drawCalls || 0; tot.coalescedRuns += last.coalescedRuns || 0; tot.multiRuns += last.multiRuns || 0; if (last.multiFallback) tot.multiFallback = true; }
          i = j;
        }
        // An empty range runs nothing: let the executor answer it (a run is never repeated).
        if (!ran) return orig.apply(this, arguments);
        if (!last) return last;
        // The summary object is the executor's own reused one: hand the caller the totals of the whole range, as an unsplit call would have.
        Object.assign(last, tot);
        return last;
      });
    }
    let shadowWrapped = false;
    if (inst && typeof inst.drawShadowCasters === 'function') {
      shadowWrapped = true;
      install(inst, 'drawShadowCasters', (orig) => function () {
        const prev = cur; cur = 2; shadowDepth++;
        try { return orig.apply(this, arguments); } finally { shadowDepth--; cur = prev; }
      });
    }
    if (typeof renderer.render === 'function') {
      install(renderer, 'render', (orig) => function () {
        if (renderDepth === 0) renderCalls++;
        renderDepth++;
        try { return orig.apply(this, arguments); } finally { renderDepth--; }
      });
    }

    const series = { total: [], objects: [], draws: [], drawsObjects: [], drawsShadow: [] };
    const endFrame = () => {
      let total = 0, objs = 0, draws = 0, drawsObjs = 0, drawsSh = 0;
      for (const name in counts) {
        const c = counts[name]; let s = sums[name]; if (s === undefined) s = sums[name] = [0, 0, 0];
        s[0] += c[0]; s[1] += c[1]; s[2] += c[2]; total += c[0] + c[1] + c[2]; objs += c[0];
        if (groupOfName[name] === 'draws') { draws += c[0] + c[1] + c[2]; drawsObjs += c[0]; drawsSh += c[2]; }
        delete counts[name];
      }
      series.total.push(total); series.objects.push(objs); series.draws.push(draws); series.drawsObjects.push(drawsObjs); series.drawsShadow.push(drawsSh);
    };
    await new Promise((resolve, reject) => {
      let k = 0, over = false;
      const timer = setTimeout(() => { over = true; reject(new Error('gl census: requestAnimationFrame did not advance (window hidden or throttled?): ' + k + ' of ' + FRAMES + ' frames in ' + TIMEOUT_MS + ' ms')); }, TIMEOUT_MS);
      const done = () => { clearTimeout(timer); resolve(); };
      const tick = () => {
        if (over) return;
        try {
          // The calls since the previous tick are one frame; the first tick only opens frame 0 (what came before it is not a whole frame).
          if (k > 0) endFrame(); else { for (const name in counts) delete counts[name]; renderCalls = 0; recs[0] = recs[1] = recs[2] = 0; }
          if (k >= FRAMES) { done(); return; }
          k++;
          raf(tick);
        } catch (e) { clearTimeout(timer); over = true; reject(e); }
      };
      try { raf(tick); } catch (e) { clearTimeout(timer); over = true; reject(e); }
    });

    const methods = {}; const groups = {};
    for (const g of GROUP_NAMES) groups[g] = { objects: 0, frame: 0, shadow: 0 };
    for (const name in sums) {
      methods[name] = { objects: sums[name][0], frame: sums[name][1], shadow: sums[name][2] };
      const g = groups[groupOfName[name] || 'other'];
      g.objects += sums[name][0]; g.frame += sums[name][1]; g.shadow += sums[name][2];
    }
    result = {
      frames: series.total.length, renderCalls, wrapped: wrappedCount, missing, extensionsWrapped,
      attribution: { executor: attributing, dynCap, shadow: shadowWrapped, records: { objects: recs[0], frame: recs[1], shadow: recs[2] } },
      methods, groups, series,
    };
  } finally {
    for (let i = installed.length - 1; i >= 0; i--) {
      const r = installed[i];
      if (r.own) Object.defineProperty(r.obj, r.key, r.desc); else delete r.obj[r.key];
    }
    delete window.__glCensusActive;
  }
  return result;
})()`;
}

const mean = (a: readonly number[]): number => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);

/** The terminal table: per group and per method, mean calls per frame by bucket. Counts are context, never cost. */
export function formatCensus(r: GlCensusResult, topMethods = 25): string[] {
  const f = Math.max(1, r.frames);
  const per = (v: number): string => (v / f).toFixed(1).padStart(9);
  const lines: string[] = [];
  lines.push(`gl-call-census: ${r.frames} frames, ${r.renderCalls} renderer.render calls, ${r.wrapped} methods wrapped${r.extensionsWrapped.length ? ` (extensions ${r.extensionsWrapped.join(',')})` : ' (no draw extension present)'}${r.missing.length ? `, missing ${r.missing.join(',')}` : ''}`);
  const a = r.attribution;
  lines.push(`  attribution ${a.executor ? 'on' : 'OFF (no acgl2 executor on the page: every call is in frame)'}${a.shadow ? '' : ', shadow bucket OFF (drawShadowCasters not wrapped)'}; dynamic band ${a.dynCap} rows; executor records/frame: objects ${(a.records.objects / f).toFixed(1)}, shadow ${(a.records.shadow / f).toFixed(1)}, other ${(a.records.frame / f).toFixed(1)}`);
  lines.push(`  calls per frame: total mean ${mean(r.series.total).toFixed(1)}, draws mean ${mean(r.series.draws).toFixed(1)} (objects ${mean(r.series.drawsObjects).toFixed(1)}, shadow ${mean(r.series.drawsShadow).toFixed(1)})`);
  lines.push(`  ${'group'.padEnd(16)}${'objects'.padStart(9)}${'frame'.padStart(9)}${'shadow'.padStart(9)}${'total'.padStart(9)}   (mean calls per frame)`);
  for (const g of Object.keys(r.groups) as GlGroup[]) {
    const c = r.groups[g];
    if (c.objects + c.frame + c.shadow === 0) continue;
    lines.push(`  ${g.padEnd(16)}${per(c.objects)}${per(c.frame)}${per(c.shadow)}${per(c.objects + c.frame + c.shadow)}`);
  }
  lines.push(`  ${'method'.padEnd(16)}${'objects'.padStart(9)}${'frame'.padStart(9)}${'shadow'.padStart(9)}${'total'.padStart(9)}`);
  const tot = (c: GlCounts): number => c.objects + c.frame + c.shadow;
  const rows = Object.entries(r.methods).sort((x, y) => tot(y[1]) - tot(x[1])).slice(0, topMethods);
  for (const [name, c] of rows) lines.push(`  ${name.padEnd(16)}${per(c.objects)}${per(c.frame)}${per(c.shadow)}${per(tot(c))}`);
  return lines;
}
