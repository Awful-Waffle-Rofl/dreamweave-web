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
  readonly what: string;
}

/** Every arm the tool knows. `three` and `acgl2` are the A/B itself; the others split the acgl2 frame into stages. */
export const ARM_SPECS: readonly ArmSpec[] = [
  { name: 'three', on: false, stopAfter: 'none', noPorted: false, legacy: false, what: 'three.js draws the whole frame (the baseline)' },
  { name: 'acgl2', on: true, stopAfter: 'none', noPorted: false, legacy: false, what: 'the acgl2 frame: sky pre-pass, acgl2 opaque, three main pass, acgl2 alpha' },
  { name: 'acgl2-legacy', on: true, stopAfter: 'none', noPorted: false, legacy: true, what: 'the acgl2 frame as it was before the host-tax work (full-scene sky pre-pass, shadow maps with the ported roots in them)' },
  { name: 'sky', on: true, stopAfter: 'sky', noPorted: false, legacy: false, what: 'game loop plus the sky pre-pass only' },
  { name: 'opaque', on: true, stopAfter: 'opaque', noPorted: false, legacy: false, what: 'plus acgl2 opaque' },
  { name: 'main', on: true, stopAfter: 'main', noPorted: false, legacy: false, what: 'plus three main pass (everything but acgl2 alpha)' },
  { name: 'nop', on: true, stopAfter: 'main', noPorted: true, legacy: false, what: 'host split on, nothing ported: three draws it all (nop minus three = the split tax)' },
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

/** The page task: one chunk = `warm` unmeasured frames then `n` measured frames with `arm` set. Evaluated in the page; returns per-frame ms arrays. */
export function chunkTaskJs(arm: string, warm: number, n: number): string {
  const s = armSpec(arm);
  return `(() => {
  const on = ${JSON.stringify(s.on)}, stop = ${JSON.stringify(s.stopAfter)}, nop = ${JSON.stringify(s.noPorted)}, legacy = ${JSON.stringify(s.legacy)};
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
  const out = { ok: true, on, arm: ${JSON.stringify(arm)}, cpu: [], total: [], stats: null, info: null, enabledSeen: null };
  dbg.setAcgl2(on);
  if (ac.acgl2 && ac.acgl2.knobs) { ac.acgl2.knobs.stopAfter = stop; ac.acgl2.knobs.noPorted = nop; ac.acgl2.knobs.keepShadowCasters = legacy; ac.acgl2.knobs.legacyPrepass = legacy; ac.acgl2.knobs.threeSky = legacy; }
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
      if (measure) { out.cpu.push(b - a); out.total.push(c - a); }
    };
    gl.finish();
    for (let i = 0; i < ${warm}; i++) one(false);
    for (let i = 0; i < ${n}; i++) one(true);
    out.enabledSeen = ac.acgl2 ? ac.acgl2.enabled === true : null;
    out.stats = ac.acgl2 && ac.acgl2.stats ? JSON.parse(JSON.stringify(ac.acgl2.stats)) : null;
    const ri = sm.renderer.info;
    out.info = { calls: ri.render.calls, triangles: ri.render.triangles, programs: ri.programs ? ri.programs.length : null };
  } finally {
    if (ac.acgl2 && ac.acgl2.knobs) { ac.acgl2.knobs.stopAfter = 'none'; ac.acgl2.knobs.noPorted = false; ac.acgl2.knobs.keepShadowCasters = false; ac.acgl2.knobs.legacyPrepass = false; ac.acgl2.knobs.threeSky = false; }
    if (hadOwnRender) sm.render = prevRender; else delete sm.render;
    if (ownNow) Object.defineProperty(perf, 'now', { value: ownNow, configurable: true, writable: true }); else delete perf.now;
    Date.now = realDateNow; Math.random = realRandom; window.requestAnimationFrame = realRaf;
  }
  return out;
})()`;
}

/** One measured chunk as the tool stores it. */
export interface ChunkRecord { rep: number; arm: string; cpu: number[]; total: number[] }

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
