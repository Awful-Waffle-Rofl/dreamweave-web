/**
 * The vsync-free acgl2 A/B (tools/acgl2-ab-uncapped.ts): the pure parts, so tests/verify-acgl2-ab-uncapped.ts can pin them.
 *
 * Why it exists: the live page is locked to the display (60 fps), so perf-ablate's per-frame numbers cannot show a throughput or GPU
 * difference, and its GPU timer includes the idle wait. This runs the game loop's own frame back to back in ONE synchronous page
 * task (time, Math.random and the camera held still, like the pixel twin) and times every frame twice: CPU (the loop returns) and
 * total (after a 1x1 readPixels, which cannot return before the frame is finished). Arms are interleaved in chunks, rotated and
 * reversed per rep so position effects cancel, and the result is read as a PAIRED per-rep difference.
 */

/** What one arm sets before its chunk. `stopAfter` and `noPorted` are the acgl2 host's debug knobs (`__ac.acgl2.knobs`). */
export interface ArmSpec {
  readonly name: string;
  /** acgl2 switch (`acDebug.setAcgl2`). */
  readonly on: boolean;
  readonly stopAfter: 'none' | 'sky' | 'opaque' | 'main';
  readonly noPorted: boolean;
  /** The host-tax work switched back off (`knobs.keepShadowCasters`, `knobs.legacyPrepass`, `knobs.threeSky`): the frame as it was before it. */
  readonly legacy: boolean;
  /** The object feed walks every part of every object every frame (`knobs.objects.partWatch` false): the frame as it was before the part-state memo. */
  readonly noWatch?: boolean;
  /** The instanced-part runs (`knobs.instParts`, `?acgl2instparts=1`): opaque creature parts that share a mesh piece and bucket go out as one instanced draw. */
  readonly instParts?: 1 | 2;
  /** The executor's run-merging switches (`Acgl2.setExecutorOptions`): 'on' = coalesce and multidraw, 'off' = neither, 'default' = what the host built the instance with (`?acgl2exec`). */
  readonly exec: 'default' | 'off' | 'on';
  readonly what: string;
}

/** Every arm the tool knows. `three` and `acgl2` are the A/B itself; the others split the acgl2 frame into stages. */
export const ARM_SPECS: readonly ArmSpec[] = [
  { name: 'three', on: false, stopAfter: 'none', noPorted: false, legacy: false, exec: 'default', what: 'three.js draws the whole frame (the baseline)' },
  { name: 'acgl2', on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'default', what: 'the acgl2 frame: sky pre-pass, acgl2 opaque, three main pass, acgl2 alpha' },
  { name: 'acgl2-legacy', on: true, stopAfter: 'none', noPorted: false, legacy: true, exec: 'default', what: 'the acgl2 frame as it was before the host-tax work (full-scene sky pre-pass, shadow maps with the ported roots in them)' },
  { name: 'acgl2-nowatch', on: true, stopAfter: 'none', noPorted: false, legacy: false, noWatch: true, exec: 'default', what: 'the acgl2 frame with the object feed walking every part of every object each frame (no part-state memo)' },
  { name: 'acgl2-exec', on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'on', what: 'the acgl2 frame with the executor run-merging switches on (coalesce and multidraw)' },
  { name: 'acgl2-noexec', on: true, stopAfter: 'none', noPorted: false, legacy: false, exec: 'off', what: 'the acgl2 frame with the executor run-merging switches off (the baseline once they default on)' },
  { name: 'acgl2-instparts', on: true, stopAfter: 'none', noPorted: false, legacy: false, instParts: 1, exec: 'default', what: 'the acgl2 frame with opaque creature parts drawn as instanced runs (one draw per mesh piece and texture bucket, per flush segment)' },
  { name: 'acgl2-instparts2', on: true, stopAfter: 'none', noPorted: false, legacy: false, instParts: 2, exec: 'default', what: 'instanced runs that also merge across flush segments with no clip surface between them (outdoors)' },
  { name: 'sky', on: true, stopAfter: 'sky', noPorted: false, legacy: false, exec: 'default', what: 'game loop plus the sky pre-pass only' },
  { name: 'opaque', on: true, stopAfter: 'opaque', noPorted: false, legacy: false, exec: 'default', what: 'plus acgl2 opaque' },
  { name: 'main', on: true, stopAfter: 'main', noPorted: false, legacy: false, exec: 'default', what: 'plus three main pass (everything but acgl2 alpha)' },
  { name: 'nop', on: true, stopAfter: 'main', noPorted: true, legacy: false, exec: 'default', what: 'host split on, nothing ported: three draws it all (nop minus three = the split tax)' },
];

export const DEFAULT_ARMS: readonly string[] = ['three', 'acgl2', 'acgl2-legacy', 'sky', 'main', 'nop'];

export function armSpec(name: string): ArmSpec {
  const s = ARM_SPECS.find((a) => a.name === name);
  if (!s) throw new Error(`unknown arm '${name}' (known: ${ARM_SPECS.map((a) => a.name).join(', ')})`);
  return s;
}

/**
 * The arm order of one rep: a Williams design (a balanced Latin square). Over n consecutive reps (n = number of arms, even) every arm
 * sits in every position exactly once AND follows every other arm exactly once, so neither a drift within a rep nor what the previous
 * arm leaves behind (a warm GPU, a grown heap) can favour one arm. For an odd n the same square is run forward, then reversed, over
 * 2n reps. (A plain rotate-and-reverse looks balanced but locks parity: with 6 arms, arms 0, 2, 4 only ever run in even positions.)
 */
export function armOrder(rep: number, arms: readonly string[]): string[] {
  const n = arms.length;
  if (n <= 1) return [...arms];
  const row = rep % n;
  const seq: number[] = [0];
  for (let j = 1; j < n; j++) seq.push(j % 2 === 1 ? (j + 1) / 2 : n - j / 2);
  const order = seq.map((v) => arms[(v + row) % n]);
  const cycle = Math.floor(rep / n);
  return n % 2 === 1 && cycle % 2 === 1 ? order.reverse() : order;
}

/**
 * The reps a run must do for its arm order to stay balanced: `reps` rounded UP to a whole number of Williams squares (n reps for an even
 * arm count, 2n for an odd one). Over any other count some arms sit in some positions, or follow some arms, one time more than the rest.
 */
export function balancedReps(reps: number, n: number): number {
  if (n <= 1) return Math.max(1, Math.ceil(reps));
  const period = n % 2 === 0 ? n : 2 * n;
  return Math.max(1, Math.ceil(reps / period)) * period;
}

/** Throws at once on an unknown, repeated or missing arm name, so a typo costs nothing instead of a whole timed run. */
export function validateArms(names: readonly string[]): void {
  if (names.length === 0) throw new Error('no arms named');
  const seen = new Set<string>();
  for (const name of names) {
    armSpec(name);
    if (seen.has(name)) throw new Error(`arm '${name}' named twice`);
    seen.add(name);
  }
}

/** The wall-clock ceiling of a run in minutes when `--budget-min` is not given: 15 s per chunk, several times what a chunk takes. */
export function defaultBudgetMin(reps: number, nArms: number): number {
  return (reps * nArms * 15) / 60;
}

/** True once a run that started `elapsedMs` ago has used up its `budgetMin` minutes (checked between chunks). */
export function budgetSpent(elapsedMs: number, budgetMin: number): boolean {
  return elapsedMs >= budgetMin * 60_000;
}

/** Frames of the untimed GL-call census at the end of a chunk. */
export const CENSUS_FRAMES = 3;

/** The page task: one chunk = `warm` unmeasured frames then `n` measured frames with `arm` set. Evaluated in the page; returns per-frame ms arrays. */
export function chunkTaskJs(arm: string, warm: number, n: number, postJs = ''): string {
  const s = armSpec(arm);
  return `(() => {
  const on = ${JSON.stringify(s.on)}, stop = ${JSON.stringify(s.stopAfter)}, nop = ${JSON.stringify(s.noPorted)}, legacy = ${JSON.stringify(s.legacy)}, noWatch = ${JSON.stringify(s.noWatch === true)}, exec = ${JSON.stringify(s.exec)}, instParts = ${JSON.stringify(s.instParts ?? 0)};
  const T = window.__twin, ac = window.__ac, dbg = window.acDebug;
  if (!T || typeof T.loop !== 'function') return { ok: false, why: 'no game loop hook' };
  const sm = ac.sceneManager, gl = sm.renderer.getContext();
  const perf = window.performance, realNow = perf.now.bind(perf);
  const ownNow = Object.prototype.hasOwnProperty.call(perf, 'now') ? perf.now : null;
  const realDateNow = Date.now, realRandom = Math.random, realRaf = window.requestAnimationFrame;
  const t0 = realNow(), d0 = Date.now();
  let seed = 0;
  const reseed = () => { seed = 0x9e3779b9; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const hadOwnRender = Object.prototype.hasOwnProperty.call(sm, 'render'), prevRender = sm.render;
  const cam0 = sm.camera; let pin = null;
  const sync1 = new Uint8Array(4);
  const out = { ok: true, on, arm: ${JSON.stringify(arm)}, cpu: [], total: [], stats: null, info: null, enabledSeen: null, acc: { n: 0, cullMs: 0, submitMs: 0, draws: 0, glCalls: 0, partsTested: 0, partsDrawn: 0, triangles: 0 } };
  dbg.setAcgl2(on);
  const inst = ac.acgl2 && ac.acgl2.debugInstance ? ac.acgl2.debugInstance() : null;
  if (inst && on) {
    if (!window.__acgl2ExecDefault) window.__acgl2ExecDefault = { coalesce: inst.executor.options.coalesce, multidraw: inst.executor.options.multidraw };
    const want = exec === 'on' ? { coalesce: true, multidraw: true } : exec === 'off' ? { coalesce: false, multidraw: false } : window.__acgl2ExecDefault;
    inst.setExecutorOptions(want);
    if (want.multidraw) inst.finishPrograms();
  }
  if (ac.acgl2 && ac.acgl2.knobs) { ac.acgl2.knobs.stopAfter = stop; ac.acgl2.knobs.noPorted = nop; ac.acgl2.knobs.keepShadowCasters = legacy; ac.acgl2.knobs.legacyPrepass = legacy; ac.acgl2.knobs.threeSky = legacy; if (ac.acgl2.knobs.objects) ac.acgl2.knobs.objects.partWatch = !noWatch; ac.acgl2.knobs.instParts = instParts === 0 ? false : instParts; }
  Object.defineProperty(perf, 'now', { value: () => t0, configurable: true, writable: true });
  Date.now = () => d0; Math.random = seeded;
  try {
    sm.render = function () {
      const c = sm.camera;
      if (c === cam0 && c.position && c.quaternion) {
        if (!pin) pin = { p: c.position.toArray(), q: c.quaternion.toArray(), s: c.scale.toArray() };
        else { c.position.fromArray(pin.p); c.quaternion.fromArray(pin.q); c.scale.fromArray(pin.s); c.updateMatrixWorld(true); }
      }
      return prevRender.apply(this, arguments);
    };
    const one = (measure) => {
      reseed();
      window.requestAnimationFrame = () => 0;
      const a = realNow();
      try { T.loop(0); } finally { window.requestAnimationFrame = realRaf; }
      const b = realNow();
      gl.finish();
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, sync1);
      const c = realNow();
      if (measure) {
        out.cpu.push(b - a); out.total.push(c - a);
        const st = ac.acgl2 && ac.acgl2.stats;
        if (st) { const q = out.acc; q.n++; q.cullMs += st.cullMs || 0; q.submitMs += st.submitMs || 0; q.draws += st.draws || 0; q.glCalls += st.glCalls || 0; q.partsTested += st.partsTested || 0; q.partsDrawn += st.partsDrawn || 0; q.triangles += st.triangles || 0; }
      }
    };
    gl.finish();
    for (let i = 0; i < ${warm}; i++) one(false);
    for (let i = 0; i < ${n}; i++) one(true);
    out.enabledSeen = ac.acgl2 ? ac.acgl2.enabled === true : null;
    // GL-level census (untimed, after the measured frames): every WebGL2 call of ${CENSUS_FRAMES} frames counted by name on the context itself, so three's draws (BatchedMesh, shadows,
    // multi-draw extension calls) and acgl2's are counted the same way; renderer.info only covers the last render() call.
    out.gl = (() => {
      if (typeof gl.getExtension !== 'function') return null;
      const proto = Object.getPrototypeOf(gl), counts = {}, wrapped = [];
      let instances = 0;
      for (const name of Object.getOwnPropertyNames(proto)) {
        let fn; try { fn = proto[name]; } catch (e) { continue; }
        if (typeof fn !== 'function' || name === 'constructor') continue;
        const orig = fn;
        const w = function () { counts[name] = (counts[name] || 0) + 1; if (name === 'drawElementsInstanced' || name === 'drawArraysInstanced') instances += arguments[arguments.length - 1]; return orig.apply(gl, arguments); };
        Object.defineProperty(gl, name, { value: w, configurable: true, writable: true }); wrapped.push(name);
      }
      let md = null;
      const ext = gl.getExtension('WEBGL_multi_draw');
      if (ext) { md = {}; for (const k of ['multiDrawElementsWEBGL', 'multiDrawElementsInstancedWEBGL', 'multiDrawArraysWEBGL', 'multiDrawArraysInstancedWEBGL']) { const o = ext[k]; if (typeof o !== 'function') continue; md[k] = o; ext[k] = function () { counts[k] = (counts[k] || 0) + 1; return o.apply(ext, arguments); }; } }
      try { for (let i = 0; i < ${CENSUS_FRAMES}; i++) one(false); } finally {
        for (const name of wrapped) delete gl[name];
        if (md) for (const k of Object.keys(md)) ext[k] = md[k];
      }
      const draw = (counts.drawElements || 0) + (counts.drawArrays || 0) + (counts.drawElementsInstanced || 0) + (counts.drawArraysInstanced || 0) + (counts.drawRangeElements || 0) + (counts.multiDrawElementsWEBGL || 0) + (counts.multiDrawElementsInstancedWEBGL || 0) + (counts.multiDrawArraysWEBGL || 0);
      let total = 0; for (const k of Object.keys(counts)) total += counts[k];
      return { frames: ${CENSUS_FRAMES}, drawCalls: draw / ${CENSUS_FRAMES}, instanced: ((counts.drawElementsInstanced || 0) + (counts.drawArraysInstanced || 0)) / ${CENSUS_FRAMES}, instances: instances / ${CENSUS_FRAMES}, multi: ((counts.multiDrawElementsWEBGL || 0) + (counts.multiDrawElementsInstancedWEBGL || 0)) / ${CENSUS_FRAMES}, glCalls: total / ${CENSUS_FRAMES}, byName: Object.fromEntries(Object.entries(counts).map(([k, v]) => [k, v / ${CENSUS_FRAMES}])) };
    })();
    if (out.gl === undefined) out.gl = null;
    ${postJs}
    out.stats = ac.acgl2 && ac.acgl2.stats ? JSON.parse(JSON.stringify(ac.acgl2.stats)) : null;
    const ri = sm.renderer.info;
    out.info = { calls: ri.render.calls, triangles: ri.render.triangles, programs: ri.programs ? ri.programs.length : null };
  } finally {
    if (inst && window.__acgl2ExecDefault) inst.setExecutorOptions(window.__acgl2ExecDefault);
    if (ac.acgl2 && ac.acgl2.knobs) { ac.acgl2.knobs.stopAfter = 'none'; ac.acgl2.knobs.noPorted = false; ac.acgl2.knobs.keepShadowCasters = false; ac.acgl2.knobs.legacyPrepass = false; ac.acgl2.knobs.threeSky = false; if (ac.acgl2.knobs.objects) ac.acgl2.knobs.objects.partWatch = true; ac.acgl2.knobs.instParts = false; }
    if (hadOwnRender) sm.render = prevRender; else delete sm.render;
    if (ownNow) Object.defineProperty(perf, 'now', { value: ownNow, configurable: true, writable: true }); else delete perf.now;
    Date.now = realDateNow; Math.random = realRandom; window.requestAnimationFrame = realRaf;
  }
  return out;
})()`;
}

/** One chunk's GL-level census, per frame (`chunkTaskJs`). */
export interface GlCensus { frames: number; drawCalls: number; instanced: number; instances: number; multi: number; glCalls: number; byName: Record<string, number> }

/** One measured chunk as the tool stores it. */
export interface ChunkRecord { rep: number; arm: string; cpu: number[]; total: number[]; /** The chunk's GL-call census (per frame; see chunkTaskJs). */ gl?: GlCensus | null; /** The acgl2 handle's last-frame stats (absent for three). */ stats?: { draws: number; glCalls: number } | null }

export function mean(xs: readonly number[]): number {
  return xs.length === 0 ? NaN : xs.reduce((a, b) => a + b, 0) / xs.length;
}

/** Linear-interpolated percentile (p in 0..1) of a copy of `xs`. */
export function quantile(xs: readonly number[], p: number): number {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const k = (s.length - 1) * p;
  const lo = Math.floor(k);
  const hi = Math.min(lo + 1, s.length - 1);
  return s[lo] + (s[hi] - s[lo]) * (k - lo);
}

export function sampleSd(xs: readonly number[]): number {
  if (xs.length < 2) return NaN;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / (xs.length - 1));
}

export interface ArmSummary {
  arm: string;
  frames: number;
  cpuMean: number; cpuP50: number; cpuP95: number;
  totalMean: number; totalP50: number; totalP95: number;
}

/** Per-arm pooled statistics over every measured frame of every chunk of that arm. */
export function summarizeArms(chunks: readonly ChunkRecord[]): ArmSummary[] {
  const by = new Map<string, { cpu: number[]; total: number[] }>();
  for (const c of chunks) {
    const a = by.get(c.arm) ?? { cpu: [], total: [] };
    for (const v of c.cpu) a.cpu.push(v);
    for (const v of c.total) a.total.push(v);
    by.set(c.arm, a);
  }
  return [...by.entries()].map(([arm, a]) => ({
    arm, frames: a.cpu.length,
    cpuMean: mean(a.cpu), cpuP50: quantile(a.cpu, 0.5), cpuP95: quantile(a.cpu, 0.95),
    totalMean: mean(a.total), totalP50: quantile(a.total, 0.5), totalP95: quantile(a.total, 0.95),
  }));
}

export interface PairedDelta {
  /** Reps in which both arms have a chunk. */
  reps: number;
  mean: number;
  sd: number;
  /** Reps in which `b` was cheaper than `a` (delta < 0). */
  bFaster: number;
}

/** Paired per-rep difference `b - a` of the chunk means (`field`: which timing). Reps missing either arm are skipped. */
export function pairedDelta(chunks: readonly ChunkRecord[], a: string, b: string, field: 'cpu' | 'total'): PairedDelta {
  const byRep = new Map<number, Map<string, number>>();
  for (const c of chunks) {
    const m = byRep.get(c.rep) ?? new Map<string, number>();
    // One run's records only: two runs both number their reps from 0, and a second (rep, arm) chunk would silently replace the first.
    if (m.has(c.arm)) throw new Error(`duplicate chunk for rep ${c.rep} arm '${c.arm}': pairedDelta takes one run's records (renumber reps before joining runs)`);
    m.set(c.arm, mean(c[field]));
    byRep.set(c.rep, m);
  }
  const d: number[] = [];
  for (const m of byRep.values()) {
    const x = m.get(a), y = m.get(b);
    if (x !== undefined && y !== undefined) d.push(y - x);
  }
  return { reps: d.length, mean: mean(d), sd: sampleSd(d), bFaster: d.filter((v) => v < 0).length };
}

/** The markdown table the tool prints and the report quotes. */
export function formatTable(chunks: readonly ChunkRecord[], baseline = 'three', candidate = 'acgl2'): string {
  const rows = summarizeArms(chunks);
  const lines = ['| arm | frames | CPU ms mean (p50 / p95) | CPU+GPU-sync ms mean (p50 / p95) |', '|---|---|---|---|'];
  for (const r of rows) {
    lines.push(`| ${r.arm} | ${r.frames} | ${r.cpuMean.toFixed(2)} (${r.cpuP50.toFixed(2)} / ${r.cpuP95.toFixed(2)}) | ${r.totalMean.toFixed(2)} (${r.totalP50.toFixed(2)} / ${r.totalP95.toFixed(2)}) |`);
  }
  for (const f of ['cpu', 'total'] as const) {
    const p = pairedDelta(chunks, baseline, candidate, f);
    if (p.reps > 0) lines.push('', `paired per rep (${candidate} - ${baseline}) ${f === 'cpu' ? 'CPU' : 'CPU+sync'}: mean ${p.mean >= 0 ? '+' : ''}${p.mean.toFixed(2)} ms, sd ${p.sd.toFixed(2)}, ${candidate} faster in ${p.bFaster}/${p.reps} reps`);
  }
  return lines.join('\n');
}

/** One-sided 95% critical values of Student's t for 1..30 degrees of freedom (standard table). */
const T95_ONE_SIDED = [
  6.3138, 2.9200, 2.3534, 2.1318, 2.0150, 1.9432, 1.8946, 1.8595, 1.8331, 1.8125,
  1.7959, 1.7823, 1.7709, 1.7613, 1.7531, 1.7459, 1.7396, 1.7341, 1.7291, 1.7247,
  1.7207, 1.7171, 1.7139, 1.7109, 1.7081, 1.7056, 1.7033, 1.7011, 1.6991, 1.6973,
];

/**
 * The one-sided 95% t quantile (P(T <= t) = 0.95) for `df` degrees of freedom: the table up to 30, then the Cornish-Fisher expansion
 * around the normal quantile 1.6449 (error under 0.001 from df 31 up). NaN for df < 1.
 */
export function tCritical95(df: number): number {
  if (!(df >= 1)) return NaN;
  const d = Math.floor(df);
  if (d <= 30) return T95_ONE_SIDED[d - 1];
  const z = 1.6448536269514722;
  return z + (z ** 3 + z) / (4 * d) + (5 * z ** 5 + 16 * z ** 3 + 3 * z) / (96 * d * d);
}

/** Which columns decide the verdict: `cpu` (default) only the CPU column; `cpuGpu` the CPU column AND the CPU+GPU-sync column. */
export type VerdictRule = 'cpu' | 'cpuGpu';

export interface VerdictOptions {
  rule?: VerdictRule;
  /** The CPU+GPU-sync column passes when its one-sided 95% upper bound is at most this many ms (default 0.2). */
  gpuToleranceMs?: number;
  /** The CPU column also needs B faster in at least this fraction of the reps (default 0.75, as ceil(0.75 n)). */
  minFasterFraction?: number;
}

export const DEFAULT_GPU_TOLERANCE_MS = 0.2;
export const DEFAULT_MIN_FASTER_FRACTION = 0.75;

export interface ColumnVerdict {
  /** The column's paired per-rep delta (B - A) in ms. */
  reps: number;
  mean: number;
  sd: number;
  /** mean + t(0.95, n-1) * sd / sqrt(n): the one-sided 95% upper bound of the true delta. NaN with fewer than 2 reps. */
  upper95: number;
  bFaster: number;
  /** The k the CPU rule requires (ceil(minFasterFraction * n)); the GPU rule has no k requirement. */
  needFaster: number;
  /** This column's own rule: CPU = upper95 < 0 AND bFaster >= needFaster; CPU+GPU-sync = upper95 <= gpuToleranceMs. */
  pass: boolean;
}

export interface Verdict {
  a: string;
  b: string;
  rule: VerdictRule;
  gpuToleranceMs: number;
  cpu: ColumnVerdict;
  cpuGpu: ColumnVerdict;
  /** `rule` 'cpu': the CPU column's pass; 'cpuGpu': both columns' pass. Both columns are always computed and reported. */
  pass: boolean;
}

function columnVerdict(p: PairedDelta, field: 'cpu' | 'total', gpuToleranceMs: number, minFasterFraction: number): ColumnVerdict {
  const upper95 = p.reps >= 2 ? p.mean + tCritical95(p.reps - 1) * p.sd / Math.sqrt(p.reps) : NaN;
  // ceil of a product that is mathematically an integer can land one high through float error (0.55 * 100 = 55.00000000000001), so round to 9 places first.
  const needFaster = Math.ceil(Math.round(minFasterFraction * p.reps * 1e9) / 1e9);
  const pass = field === 'cpu'
    ? upper95 < 0 && p.bFaster >= needFaster
    : upper95 <= gpuToleranceMs;
  return { reps: p.reps, mean: p.mean, sd: p.sd, upper95, bFaster: p.bFaster, needFaster, pass };
}

/**
 * The pass/fail rule for "arm B is not slower than arm A": the paired per-rep delta (B - A) of the chunk means, for BOTH the CPU column
 * and the CPU+GPU-sync column. A column passes on its own rule (see ColumnVerdict.pass); `rule` says which columns the overall `pass`
 * needs. Fewer than 2 paired reps never passes (no spread to bound).
 */
export function verdictFor(records: readonly ChunkRecord[], armA: string, armB: string, opts: VerdictOptions = {}): Verdict {
  const rule = opts.rule ?? 'cpu';
  const gpuToleranceMs = opts.gpuToleranceMs ?? DEFAULT_GPU_TOLERANCE_MS;
  const frac = opts.minFasterFraction ?? DEFAULT_MIN_FASTER_FRACTION;
  const cpu = columnVerdict(pairedDelta(records, armA, armB, 'cpu'), 'cpu', gpuToleranceMs, frac);
  const cpuGpu = columnVerdict(pairedDelta(records, armA, armB, 'total'), 'total', gpuToleranceMs, frac);
  return { a: armA, b: armB, rule, gpuToleranceMs, cpu, cpuGpu, pass: rule === 'cpu' ? cpu.pass : cpu.pass && cpuGpu.pass };
}

/** The per-cell verdict table (one row per scene x preset cell) the tool prints under `--verdict`. */
export function formatVerdictTable(cells: ReadonlyArray<{ cell: string; verdict: Verdict }>): string {
  const sign = (v: number): string => (Number.isNaN(v) ? 'n/a' : `${v >= 0 ? '+' : ''}${v.toFixed(2)}`);
  const lines = ['| cell | reps | CPU delta ms (mean, upper95) | B faster (need) | CPU+sync delta ms (mean, upper95) | CPU | CPU+sync | verdict |', '|---|---|---|---|---|---|---|---|'];
  for (const { cell, verdict: v } of cells) {
    const gpuRule = v.rule === 'cpuGpu';
    lines.push(`| ${cell} | ${v.cpu.reps} | ${sign(v.cpu.mean)}, ${sign(v.cpu.upper95)} | ${v.cpu.bFaster}/${v.cpu.reps} (${v.cpu.needFaster}) | ${sign(v.cpuGpu.mean)}, ${sign(v.cpuGpu.upper95)} | ${v.cpu.pass ? 'pass' : 'FAIL'} | ${v.cpuGpu.pass ? 'pass' : 'FAIL'}${gpuRule ? '' : ' (not counted)'} | ${v.pass ? 'PASS' : 'FAIL'} |`);
  }
  if (cells.length > 0) {
    const v = cells[0].verdict;
    lines.push('', `delta = ${v.b} - ${v.a} per rep. Rule ${v.rule}: CPU passes when upper95 < 0 and ${v.b} is faster in at least 75% of reps${v.rule === 'cpuGpu' ? `; CPU+sync passes when upper95 <= ${v.gpuToleranceMs} ms` : ' (CPU+sync is reported, not counted)'}.`);
  }
  return lines.join('\n');
}

/** Parses `--gpu-tolerance-ms`: a finite number >= 0, else throws (a typo must not turn into a silent NaN that fails the GPU column with no reason). */
export function parseToleranceMs(raw: string): number {
  const v = raw.trim() === '' ? NaN : Number(raw);
  if (!Number.isFinite(v) || v < 0) throw new Error(`--gpu-tolerance-ms must be a number >= 0 (got '${raw}')`);
  return v;
}

/** Exit code of a tool run whose verdict failed (the run itself was fine). */
export const VERDICT_FAIL_EXIT = 4;

/**
 * The decision of `tools/acgl2-ab-uncapped.ts --verdict`, pure so a test can pin it: acgl2 (B) against three (A), the CPU rule by default and
 * CPU plus CPU+GPU-sync with `gpu`, and the exit code the tool returns (0 pass, 4 fail).
 */
export function cellVerdict(records: readonly ChunkRecord[], o: { gpu: boolean; gpuToleranceMs: number }): { verdict: Verdict; exitCode: 0 | 4 } {
  const verdict = verdictFor(records, 'three', 'acgl2', { rule: o.gpu ? 'cpuGpu' : 'cpu', gpuToleranceMs: o.gpuToleranceMs });
  return { verdict, exitCode: verdict.pass ? 0 : VERDICT_FAIL_EXIT };
}

/** Per arm: mean over chunks of the GL-level draw calls and all GL calls per frame (the census at the end of each chunk; three's and acgl2's draws counted the same way). */
export function formatGlCensusTable(chunks: readonly ChunkRecord[]): string {
  const by = new Map<string, { draw: number[]; inst: number[]; instances: number[]; calls: number[]; accDraws: number[] }>();
  for (const c of chunks) {
    if (!c.gl) continue;
    const a = by.get(c.arm) ?? { draw: [], inst: [], instances: [], calls: [], accDraws: [] };
    a.draw.push(c.gl.drawCalls); a.inst.push(c.gl.instanced); a.instances.push(c.gl.instances); a.calls.push(c.gl.glCalls);
    if (c.stats) a.accDraws.push(c.stats.draws);
    by.set(c.arm, a);
  }
  if (by.size === 0) return '';
  const f = (xs: readonly number[]): string => (xs.length === 0 ? 'n/a' : mean(xs).toFixed(0));
  const lines = ['| arm | GL draw calls/frame | of which instanced | instances/frame | all GL calls/frame | acgl2 draws/frame |', '|---|---|---|---|---|---|'];
  for (const [arm, a] of by) lines.push(`| ${arm} | ${f(a.draw)} | ${f(a.inst)} | ${f(a.instances)} | ${f(a.calls)} | ${f(a.accDraws)} |`);
  return lines.join('\n');
}

/**
 * Page code for the instanced-part coverage census (`tools/acgl2-ab-uncapped.ts --census`), run inside a chunk after the measured frames (`one`, `out`, `ac` and `gl` are in scope).
 * It draws one frame with the plain list and reads the opaque list: how many records are creature (dynamic) opaque, static, clip, terrain; how many distinct
 * (bucket, firstIndex, count) keys the dynamic opaque records fall into per flush segment, across all segments, and across clip-free segment groups; how many are singletons.
 */
export const CENSUS_POST_JS = `
    out.census = (() => {
      const inst = ac.acgl2.debugInstance(), w = inst.world;
      ac.acgl2.knobs.instParts = false; w.setListCensus(true); one(false);
      const L = w.opaqueList, n = w.opaqueCount, seg = w.listSegOf, dynCap = w.dynCap, st = w.listStats;
      const clipSegs = new Set(); for (let k = 0; k < n; k++) if (L[k * 6] === 1) clipSegs.add(seg[k]);
      const maxSeg = st.segments;
      const group = new Int32Array(maxSeg + 2); for (let s = 0; s < maxSeg + 1; s++) group[s + 1] = group[s] + (clipSegs.has(s) ? 1 : 0);
      const cls = { dynOpaque: 0, staticOpaque: 0, clip: 0, landPunch: 0, other: 0 };
      const keys = { seg: new Map(), all: new Map(), group: new Map() };
      const perSeg = new Map(), buckets = new Set(), pieces = new Set();
      for (let k = 0; k < n; k++) {
        const o = k * 6, pl = L[o], bucket = L[o + 1], part = L[o + 2], first = L[o + 4], count = L[o + 5];
        if (pl === 0 && part < dynCap) {
          cls.dynOpaque++;
          const base = bucket + '/' + first + '/' + count;
          for (const [name, tag] of [['seg', seg[k]], ['all', 0], ['group', group[seg[k]]]]) { const key = tag + ':' + base; keys[name].set(key, (keys[name].get(key) || 0) + 1); }
          perSeg.set(seg[k], (perSeg.get(seg[k]) || 0) + 1); buckets.add(bucket); pieces.add(first + '/' + count);
        } else if (pl === 0 || pl === 5) cls.staticOpaque++;
        else if (pl === 1) cls.clip++;
        else if (pl === 3 || pl === 4) cls.landPunch++;
        else cls.other++;
      }
      const summarize = (m) => { let single = 0, big = 0, max = 0; for (const v of m.values()) { if (v === 1) single++; else big += v; if (v > max) max = v; } return { keys: m.size, singletonKeys: single, recordsInRuns: big, maxRun: max, drawsAfter: m.size }; };
      return { records: n, classes: cls, segments: maxSeg, clipSegments: clipSegs.size, dynPerSegment: [...perSeg.entries()].sort((a, b) => a[0] - b[0]).map(([s, c]) => s + ':' + c).join(' '),
        distinctBuckets: buckets.size, distinctPieces: pieces.size, perSegment: summarize(keys.seg), acrossAll: summarize(keys.all), acrossClipFreeGroups: summarize(keys.group),
        flushes: { building: st.buildingFlushes, threshold: st.thresholdFlushes, landscape: st.landscapeFlushes, frameEnd: st.frameEndFlushes } };
    })();
    ac.acgl2.debugInstance().world.setListCensus(false);
`;

/**
 * Page code for the pixel proof (`--pixels`): the same frame drawn with the plain list, per-segment runs and cross-segment runs (the clock, Math.random and the camera are held by the
 * chunk, so the three frames hold the same state); the full drawing buffer is read each time and compared byte by byte.
 */
export const PIXELS_POST_JS = `
    out.pixels = (() => {
      const inst = ac.acgl2.debugInstance();
      const W = gl.drawingBufferWidth, H = gl.drawingBufferHeight;
      const grab = (mode) => { ac.acgl2.knobs.instParts = mode; one(false); const b = new Uint8Array(W * H * 4); gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, b); return b; };
      const a = grab(false), b1 = grab(1), b2 = grab(2), a2 = grab(false);
      const diff = (x, y) => { let n = 0, mx = 0, px = 0; for (let i = 0; i < x.length; i += 4) { let d = 0; for (let c = 0; c < 4; c++) { const e = Math.abs(x[i + c] - y[i + c]); if (e > d) d = e; } if (d > 0) px++; n += d > 0 ? 1 : 0; if (d > mx) mx = d; } return { differingPixels: px, maxChannelDiff: mx }; };
      let nonBlack = 0; for (let i = 0; i < a.length; i += 4) if (a[i] | a[i + 1] | a[i + 2]) nonBlack++;
      ac.acgl2.knobs.instParts = false;
      return { width: W, height: H, nonBlackPixels: nonBlack, plainVsPlainAgain: diff(a, a2), plainVsPerSegment: diff(a, b1), plainVsAcrossSegments: diff(a, b2) };
    })();
`;
