/**
 * WebGL call census instrument (a page task, like the ablation catalog's in tools/lib/ablations.ts).
 *
 * `glCensusTask(frames)` answers a JS source string for an async page expression. Evaluated in the game page it wraps the methods of the renderer's
 * WebGL2RenderingContext (`window.__ac.sceneManager.renderer.getContext()`) with counting forwarders, records `frames` requestAnimationFrame-bounded
 * frames, then puts every wrapped method back EXACTLY (own-ness and identity), also when the recording throws. It answers a `GlCensusResult`.
 *
 * Every call is counted under the bucket that is current when it happens:
 *   - `objects`: inside `renderer.renderBufferDirect` for an object whose ancestor chain reaches a server-object root (tools/lib/ablations.ts
 *                OBJECT_ROOTS_JS, plus the local player's mesh), or for the objbatch BatchedMesh (`userData.objectBatchClass`, name `dw-objbatch`,
 *                which sits in the scene and not under the server object it draws parts of);
 *   - `frame`:   everything else (the frame's own state, the sky, terrain, scenery, statics, UI, shadow passes, and the onBeforeRender hooks, which three
 *                runs just BEFORE renderBufferDirect, so a batch's own per-draw uploads there land in `frame`).
 * Attribution never changes rendering: the only extra wrapper is a forwarder on `renderBufferDirect` that sets the bucket around the real call.
 *
 * Counts are context, never cost (docs/perf-lab.md section 1): they explain what a CPU profile's submit time was spent on, nothing more.
 */

import { OBJECT_ROOTS_JS } from './ablations.ts';

/** The two buckets, in output order. */
export const GL_BUCKETS = ['objects', 'frame'] as const;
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

export interface GlCounts { objects: number; frame: number }

export interface GlCensusResult {
  frames: number;
  /** Outermost renderer.render calls seen while recording (0 when render could not be wrapped). */
  renderCalls: number;
  /** Context methods wrapped. */
  wrapped: number;
  /** GL_EXPECTED_METHODS the context does not have. */
  missing: string[];
  attribution: {
    /** renderBufferDirect was wrapped (false: every call is in `frame`, and the split says nothing). */
    renderBufferDirect: boolean;
    /** Server-object roots seen at the last frame boundary. */
    rootCount: number;
    /** renderBufferDirect calls per bucket (`objects` includes the objbatch BatchedMesh). */
    rbdCalls: GlCounts;
    /** The objbatch BatchedMesh's share of `rbdCalls.objects`. */
    batchedCalls: number;
  };
  /** Total calls over all recorded frames, per method and bucket. */
  methods: Record<string, GlCounts>;
  /** Total calls over all recorded frames, per group and bucket. */
  groups: Record<GlGroup, GlCounts>;
  /** Per recorded frame: all calls, and the draws, in total and under `objects`. */
  series: { total: number[]; objects: number[]; draws: number[]; drawsObjects: number[] };
}

/** `frames` is the number of frames to record; it is clamped to at least 1. */
export function glCensusTask(frames: number): string {
  const n = Math.max(1, Math.floor(frames));
  return `(async () => {
  const GROUPS = ${JSON.stringify(GL_GROUP_SOURCES)}.map((g) => [g[0], new RegExp(g[1])]);
  const GROUP_NAMES = ${JSON.stringify(GL_GROUPS)};
  const EXPECTED = ${JSON.stringify(GL_EXPECTED_METHODS)};
  const FRAMES = ${n};
  const ac = window.__ac;
  if (!ac || !ac.sceneManager || !ac.sceneManager.renderer) throw new Error('gl census: window.__ac.sceneManager.renderer is missing');
  if (window.__glCensusActive) throw new Error('gl census: a census is already installed in this page');
  const renderer = ac.sceneManager.renderer;
  const gl = typeof renderer.getContext === 'function' ? renderer.getContext() : null;
  if (!gl) throw new Error('gl census: the renderer has no WebGL context');
  const raf = (typeof requestAnimationFrame === 'function') ? requestAnimationFrame : window.requestAnimationFrame.bind(window);

  // ---- state
  let cur = 1;                       // 0 = objects, 1 = frame
  const counts = Object.create(null); // method -> [objects, frame] this frame
  const sums = Object.create(null);   // method -> [objects, frame] over the recording
  const groupOf = (name) => { for (const g of GROUPS) if (g[1].test(name)) return g[0]; return 'other'; };
  const groupOfName = Object.create(null);
  let renderDepth = 0, renderCalls = 0;
  const rbd = [0, 0]; let batched = 0;
  let roots = new Set(); let verdicts = new WeakMap();

  // ---- install records (restored in the finally below)
  const installed = [];
  const install = (obj, key, make) => {
    const own = Object.prototype.hasOwnProperty.call(obj, key);
    const desc = own ? Object.getOwnPropertyDescriptor(obj, key) : null;
    const orig = obj[key];
    installed.push({ obj, key, own, desc });
    Object.defineProperty(obj, key, { value: make(orig), configurable: true, writable: true, enumerable: true });
  };

  // Function-valued data properties along the context's prototype chain (no accessor is read).
  const names = [];
  { const seen = new Set(); let o = gl;
    while (o && o !== Object.prototype) {
      for (const k of Object.getOwnPropertyNames(o)) {
        if (k === 'constructor' || seen.has(k)) continue;
        seen.add(k);
        const d = Object.getOwnPropertyDescriptor(o, k);
        if (d && typeof d.value === 'function') names.push(k);
      }
      o = Object.getPrototypeOf(o);
    } }
  const missing = EXPECTED.filter((k) => typeof gl[k] !== 'function');

  // The ablation catalog's own predicate for server-object meshes (OBJECT_ROOTS_JS, the local player excluded), plus the local player's mesh:
  // the player's parts are server-object parts too.
  const objectRoots = (${OBJECT_ROOTS_JS});
  const rootsNow = () => {
    const out = new Set();
    for (const m of objectRoots()) if (m) out.add(m);
    const som = ac.serverObjectManager;
    if (som && typeof som.getAllObjects === 'function') { const p = som.getAllObjects().get(som.localPlayerGuid); if (p && p.mesh) out.add(p.mesh); }
    return out;
  };
  const isObjectsDraw = (obj) => {
    if (!obj) return false;
    const hit = verdicts.get(obj); if (hit !== undefined) return hit;
    let v = false;
    const ud = obj.userData;
    if ((ud && ud.objectBatchClass !== undefined) || obj.name === 'dw-objbatch') v = 'batch';
    else { for (let p = obj, i = 0; p && i < 64; p = p.parent, i++) if (roots.has(p)) { v = true; break; } }
    verdicts.set(obj, v);
    return v;
  };

  let result = null;
  window.__glCensusActive = true;
  try {
    for (const name of names) {
      groupOfName[name] = groupOf(name);
      install(gl, name, (orig) => function () {
        let c = counts[name]; if (c === undefined) c = counts[name] = [0, 0];
        c[cur]++;
        return orig.apply(this, arguments);
      });
    }
    let attributing = false;
    if (typeof renderer.renderBufferDirect === 'function') {
      attributing = true;
      install(renderer, 'renderBufferDirect', (orig) => function () {
        const v = isObjectsDraw(arguments[4]);
        const prev = cur;
        cur = v ? 0 : 1;
        rbd[cur]++; if (v === 'batch') batched++;
        try { return orig.apply(this, arguments); } finally { cur = prev; }
      });
    }
    if (typeof renderer.render === 'function') {
      install(renderer, 'render', (orig) => function () {
        if (renderDepth === 0) renderCalls++;
        renderDepth++;
        try { return orig.apply(this, arguments); } finally { renderDepth--; }
      });
    }

    const series = { total: [], objects: [], draws: [], drawsObjects: [] };
    const endFrame = () => {
      let total = 0, objs = 0, draws = 0, drawsObjs = 0;
      for (const name in counts) {
        const c = counts[name]; let s = sums[name]; if (s === undefined) s = sums[name] = [0, 0];
        s[0] += c[0]; s[1] += c[1]; total += c[0] + c[1]; objs += c[0];
        if (groupOfName[name] === 'draws') { draws += c[0] + c[1]; drawsObjs += c[0]; }
        delete counts[name];
      }
      series.total.push(total); series.objects.push(objs); series.draws.push(draws); series.drawsObjects.push(drawsObjs);
    };
    roots = rootsNow();
    await new Promise((resolve, reject) => {
      let k = 0;
      const tick = () => {
        try {
          // The calls since the previous tick are one frame; the first tick only opens frame 0 (what came before it is not a whole frame).
          if (k > 0) endFrame(); else { for (const name in counts) delete counts[name]; renderCalls = 0; rbd[0] = rbd[1] = 0; batched = 0; }
          if (k >= FRAMES) { resolve(); return; }
          k++;
          roots = rootsNow(); verdicts = new WeakMap();
          raf(tick);
        } catch (e) { reject(e); }
      };
      raf(tick);
    });

    const methods = {}; const groups = {};
    for (const g of GROUP_NAMES) groups[g] = { objects: 0, frame: 0 };
    for (const name in sums) {
      methods[name] = { objects: sums[name][0], frame: sums[name][1] };
      const g = groups[groupOfName[name] || 'other'];
      g.objects += sums[name][0]; g.frame += sums[name][1];
    }
    result = {
      frames: series.total.length, renderCalls, wrapped: names.length, missing,
      attribution: { renderBufferDirect: attributing, rootCount: roots.size, rbdCalls: { objects: rbd[0], frame: rbd[1] }, batchedCalls: batched },
      methods, groups, series,
    };
  } finally {
    for (let i = installed.length - 1; i >= 0; i--) {
      const r = installed[i];
      if (r.own) Object.defineProperty(r.obj, r.key, r.desc); else delete r.obj[r.key];
    }
    window.__glCensusActive = false;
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
  lines.push(`gl-call-census: ${r.frames} frames, ${r.renderCalls} renderer.render calls, ${r.wrapped} context methods wrapped${r.missing.length ? `, missing ${r.missing.join(',')}` : ''}`);
  const a = r.attribution;
  lines.push(`  attribution ${a.renderBufferDirect ? 'on' : 'OFF (renderBufferDirect not wrapped: every call is in frame)'}; ${a.rootCount} server-object roots; renderBufferDirect calls/frame: objects ${(a.rbdCalls.objects / f).toFixed(1)} (batch ${(a.batchedCalls / f).toFixed(1)}), other ${(a.rbdCalls.frame / f).toFixed(1)}`);
  lines.push(`  calls per frame: total mean ${mean(r.series.total).toFixed(1)}, draws mean ${mean(r.series.draws).toFixed(1)} (objects ${mean(r.series.drawsObjects).toFixed(1)})`);
  lines.push(`  ${'group'.padEnd(16)}${'objects'.padStart(9)}${'frame'.padStart(9)}${'total'.padStart(9)}   (mean calls per frame)`);
  for (const g of Object.keys(r.groups) as GlGroup[]) {
    const c = r.groups[g];
    if (c.objects + c.frame === 0) continue;
    lines.push(`  ${g.padEnd(16)}${per(c.objects)}${per(c.frame)}${per(c.objects + c.frame)}`);
  }
  lines.push(`  ${'method'.padEnd(16)}${'objects'.padStart(9)}${'frame'.padStart(9)}${'total'.padStart(9)}`);
  const rows = Object.entries(r.methods).sort((x, y) => (y[1].objects + y[1].frame) - (x[1].objects + x[1].frame)).slice(0, topMethods);
  for (const [name, c] of rows) lines.push(`  ${name.padEnd(16)}${per(c.objects)}${per(c.frame)}${per(c.objects + c.frame)}`);
  return lines;
}
