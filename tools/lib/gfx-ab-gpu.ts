/**
 * gfx-ab gpu mode (`--mode gpu`, U0b/U0c): the GPU time of each acgl2 pass on the frame as it ships, and the checks that say whether to believe it.
 *
 * What it measures. The page runs the game loop's own frame back to back in one synchronous task (tools/lib/acgl2-ab-lib.ts chunkTaskJs, the method of cost mode), with acgl2's per-pass GPU
 * timer on (packages/acgl2/src/gl/GpuPassTimer.ts: one EXT_disjoint_timer_query_webgl2 TIME_ELAPSED query per pass: shadow, sky0, opaque, sky1, alpha, post.resolve, every post stage, post.composite,
 * markers). Results land after the task and are drained by the next one. Arms alternate chunk by chunk (Williams order) inside ONE page so drift cancels:
 *   preset/passes    the preset as shipped (its overrides cleared), timer in PASSES mode: per-pass ms. This is the baseline.
 *   none/passes      every effect off: the fixed cost of the frame without Enhanced effects.
 * and with `--check` also
 *   preset/passes-b  the same arm a second time: the A/A control (the same frame timed twice must agree).
 *   preset/frame     the same frame with ONE query across the whole frame (clear to overlay): the reference the per-pass sum must be close to and below.
 * Per frame the tool also has CPU (the loop returns) and total (after gl.finish + readPixels). With `--check` it then runs a LIVE window (the game's own rAF loop, no twin) twice: with the
 * old whole-sm.render timer of the three.js era (the `gpuMs` method of tools/lib/perf-frame-recorder.ts), then with the new timer in alternate mode, to say whether the flat 12.7 ms reading
 * that method gave on two GPUs appears with either.
 *
 * Pure parts (arguments, statistics, the report) are pinned by tests/verify-gfx-ab-gpu.ts. The page access is injected (BuildPage).
 */
import { NO_EFFECTS, type GfxEffects, type GfxPreset } from '../../packages/renderer/src/dreamweave/gfx/contract.ts';
import { armOrder } from './acgl2-ab-lib.ts';
import { measureChunk, type BuildPage } from './acgl2-verify-run.ts';
import { preparePresetJs, readEffectsJs, waitGradeInline, STANDARD_SCENES } from './gfx-ab-cost.ts';
import { BufferSizeError, chunkMean, flatCheck, fmt, observedStepMs, paired, passTable, seriesStat, type GpuRec, type GpuTimerReport, type PairedStat, type PassTable, type SeriesStat } from './gpu-pass-lib.ts';

export class GpuUsageError extends Error {}
export { BufferSizeError };

export interface GpuOptions {
  scenes: string[]; preset: GfxPreset; reps: number; chunk: number; warm: number; settleMs: number; liveTime: boolean;
  /** The drawing buffer to run at, `1920x1080` by default for this mode (a number pair); the run refuses to go on when the page's buffer is another size. */
  viewport: { width: number; height: number } | null;
  check: boolean; liveSec: number; budgetMin: number; label: string; runsDir: string; help: boolean;
}

export const DEFAULT_GPU_REPS = 30;
export const GPU_VIEWPORT = { width: 1920, height: 1080 };

export const GPU_USAGE = `gfx-ab gpu mode (--mode gpu): per-pass GPU time of the acgl2 frame as it ships.

Usage: bash tools/acgl2-live-twin.sh npx tsx tools/gfx-ab.ts --mode gpu [options]     (a sim job: sim submit --class exclusive --machine alt|midrange1 --scene 0:0x<landblock> --no-page --mem 5 ...)
Options:
  --scenes <a,b,...>   perf-lab scenarios (default ${STANDARD_SCENES.join(',')})
  --preset <p>         the preset measured (low|medium|high, default high); its overrides are cleared, so its own effect vector is in force
  --reps <n>           chunks per arm (default ${DEFAULT_GPU_REPS}; at least 6); one more warm rep runs first and is thrown away
  --chunk <n> --warm <n> --settle-ms <n>   frames per chunk (100), unmeasured frames before it (30), wait after a switch (400)
  --time <frozen|live>   as cost mode (default frozen)
  --viewport <WxH>     the drawing buffer to run at (default ${GPU_VIEWPORT.width}x${GPU_VIEWPORT.height}); the page's real drawing buffer is read back and the run stops when it differs
  --check              add the validation arms (A/A, whole-frame reference) and the live window comparing the old timer with the new one
  --live-sec <n>       length of each live window in seconds (default 8)
  --budget-min <n>     wall-clock ceiling (default 60) --label <name> --runs-dir <dir>   the report goes to <runs-dir>/<label>/gfx-ab-gpu.json
Exit: 0 ok; 1 error; 2 usage; 3 the run stopped early or the drawing buffer was not the requested size.`;

export function parseViewport(v: string, flag = '--viewport'): { width: number; height: number } {
  const m = /^(\d{3,5})x(\d{3,5})$/.exec(v);
  if (!m) throw new GpuUsageError(`${flag} needs <width>x<height> (e.g. 1920x1080), got '${v}'`);
  return { width: Number(m[1]), height: Number(m[2]) };
}

export function parseGpuArgs(argv: readonly string[], nowIso: string = new Date().toISOString()): GpuOptions {
  const o: GpuOptions = {
    scenes: [...STANDARD_SCENES], preset: 'high', reps: DEFAULT_GPU_REPS, chunk: 100, warm: 30, settleMs: 400, liveTime: false, viewport: { ...GPU_VIEWPORT },
    check: false, liveSec: 8, budgetMin: 60, label: `gfx-ab-gpu-${nowIso.replace(/[:.]/g, '-')}`, runsDir: 'runs-acgl2', help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = (): string => { const v = argv[++i]; if (v === undefined || v.startsWith('--')) throw new GpuUsageError(`${a} needs a value`); return v; };
    const num = (min: number, int = true): number => { const v = val(); const n = Number(v); if (!Number.isFinite(n) || n < min || (int && !Number.isInteger(n))) throw new GpuUsageError(`${a} needs ${int ? 'an integer' : 'a number'} >= ${min}, got '${v}'`); return n; };
    switch (a) {
      case '-h': case '--help': o.help = true; break;
      case '--scenes': { const l = val().split(',').map((s) => s.trim()).filter(Boolean); if (!l.length) throw new GpuUsageError('--scenes needs at least one name'); o.scenes = l; break; }
      case '--preset': { const p = val(); if (p !== 'low' && p !== 'medium' && p !== 'high') throw new GpuUsageError(`--preset is low, medium or high, got '${p}'`); o.preset = p; break; }
      case '--reps': o.reps = num(6); break;
      case '--chunk': o.chunk = num(10); break;
      case '--warm': o.warm = num(0); break;
      case '--settle-ms': o.settleMs = num(0); break;
      case '--time': { const t = val(); if (t !== 'frozen' && t !== 'live') throw new GpuUsageError(`--time is frozen or live, got '${t}'`); o.liveTime = t === 'live'; break; }
      case '--viewport': o.viewport = parseViewport(val()); break;
      case '--check': o.check = true; break;
      case '--live-sec': o.liveSec = num(2); break;
      case '--budget-min': o.budgetMin = num(1); break;
      case '--label': { o.label = val(); if (!/^[A-Za-z0-9._-]+$/.test(o.label)) throw new GpuUsageError(`--label may hold only letters, digits, . _ - (got '${o.label}')`); break; }
      case '--runs-dir': o.runsDir = val(); break;
      default: throw new GpuUsageError(`unknown option '${a}'`);
    }
  }
  return o;
}

// ---- variants ---------------------------------------------------------------------------------------------------------------------------

export interface Variant { id: string; effects: 'preset' | 'none'; timer: 'passes' | 'frame' }

/** The arms of one scene, in the order `armOrder` rotates them. */
export function variantsOf(check: boolean): Variant[] {
  const v: Variant[] = [{ id: 'preset/passes', effects: 'preset', timer: 'passes' }, { id: 'none/passes', effects: 'none', timer: 'passes' }];
  if (check) v.push({ id: 'preset/passes-b', effects: 'preset', timer: 'passes' }, { id: 'preset/frame', effects: 'preset', timer: 'frame' });
  return v;
}

/** The page expression that puts an explicit effect vector in force and reads back what IS in force. */
export const setVectorJs = (vec: GfxEffects): string => `(() => {
  const g = window.__ac && window.__ac.gfx;
  if (!g || typeof g.setEffects !== 'function') return { ok: false, why: 'window.__ac.gfx is missing' };
  g.setEffects(${JSON.stringify(vec)}, { persist: false });
  const s = g.get();
  return { ok: true, active: s.active, effects: s.effects };
})()`;

/** The drawing buffer the page really has (the world canvas's context). */
export const DRAWING_BUFFER_JS = `(() => { const sm = window.__ac && window.__ac.sceneManager; if (!sm || !sm.renderer) return null; const gl = sm.renderer.getContext(); return { w: gl.drawingBufferWidth, h: gl.drawingBufferHeight, dpr: window.devicePixelRatio, inner: [window.innerWidth, window.innerHeight] }; })()`;

export interface BufferReading { w: number; h: number; dpr: number; inner: number[] }
/** Why the page's drawing buffer is not the requested size, or null when it is. */
export function bufferProblem(got: BufferReading | null, want: { width: number; height: number } | null): string | null {
  if (want === null) return null;
  if (got === null) return 'the page has no world canvas to read the drawing buffer from';
  if (got.w !== want.width || got.h !== want.height) return `the drawing buffer is ${got.w}x${got.h} (window ${got.inner.join('x')}, devicePixelRatio ${got.dpr}), not the requested ${want.width}x${want.height}`;
  return null;
}

// ---- the run ----------------------------------------------------------------------------------------------------------------------------

export interface GpuChunk { rep: number; variant: string; cpu: number[]; total: number[]; gpu: GpuRec[]; report?: GpuTimerReport }

export interface VariantSummary {
  id: string; chunks: number;
  cpu: SeriesStat; total: SeriesStat; gpu: PassTable;
  /** The smallest step between distinct per-pass readings (ms): the timer's resolution as the data shows it. */
  stepMs: number | null;
  /** Frames the timer did not report (dropped, disjoint) over the measured frames asked for. */
  missing: number; asked: number;
}

export interface LiveWindow {
  /** The old method: one TIME_ELAPSED around the whole sm.render(), read later, per rAF frame. */
  legacy: { frames: number; stat: SeriesStat; flat: { flat: boolean; distinct: number; note: string } } | null;
  /** The new timer in alternate mode on the game's own rAF loop. */
  frameKind: { frames: number; stat: SeriesStat; flat: { flat: boolean; distinct: number; note: string } } | null;
  passesKind: { frames: number; sum: SeriesStat } | null;
  fps: number | null;
  note: string;
}

export interface CheckReport {
  /** A/A: the same arm twice, the paired difference of the chunk means per pass and for the sum. */
  aa: Record<string, PairedStat>;
  /** whole-frame reference minus the per-pass sum (chunk means, paired), the sum's share of the frame, and the sum's own median. */
  frameVsSum: PairedStat & { ratio: number; sumMedian: number; frameMedian: number };
  aaConsistent: boolean; sumBelowFrame: boolean; sumClose: boolean;
  /** The whole-frame series sits on one value (the old artifact's signature). */
  frameFlat: { flat: boolean; distinct: number; note: string };
  live: LiveWindow | null;
}

export interface GpuSceneResult {
  scene: string; preset: GfxPreset; viewport: { w: number; h: number } | null; time: 'frozen' | 'live'; reps: number; chunk: number;
  variants: VariantSummary[]; check: CheckReport | null; stopped: string | null; renderer?: string;
}

/** The statistics of one arm over its recorded chunks. */
export function summarize(id: string, chunks: readonly GpuChunk[], chunkAsked: number): VariantSummary {
  const mine = chunks.filter((c) => c.variant === id);
  const gpu = mine.flatMap((c) => c.gpu);
  const values = gpu.flatMap((r) => (r.kind === 'frame' ? (r.frameMs === null ? [] : [r.frameMs]) : Object.values(r.ms)));
  const asked = mine.length * chunkAsked;
  return { id, chunks: mine.length, cpu: seriesStat(mine.flatMap((c) => c.cpu)), total: seriesStat(mine.flatMap((c) => c.total)), gpu: passTable(gpu), stepMs: observedStepMs(values), missing: Math.max(0, asked - gpu.length), asked };
}

/** Per rep, the chunk mean of one pass (or 'sum' / 'frame') for an arm; reps are aligned by index between arms through `rep`. */
function repMeans(chunks: readonly GpuChunk[], id: string, pass: string): Map<number, number> {
  const m = new Map<number, number>();
  for (const c of chunks) if (c.variant === id) { const v = chunkMean(c.gpu, pass); if (Number.isFinite(v)) m.set(c.rep, v); }
  return m;
}
function pairedBy(a: Map<number, number>, b: Map<number, number>): PairedStat {
  const reps = [...a.keys()].filter((k) => b.has(k)).sort((x, y) => x - y);
  return paired(reps.map((k) => a.get(k)!), reps.map((k) => b.get(k)!));
}

/** The A/A and sum-versus-frame checks over the recorded chunks of a `--check` run. */
export function checkOf(chunks: readonly GpuChunk[], live: LiveWindow | null): CheckReport {
  const base = summarize('preset/passes', chunks, 1);
  const names = ['sum', ...Object.keys(base.gpu.passes)];
  const aa: Record<string, PairedStat> = {};
  for (const n of names) aa[n] = pairedBy(repMeans(chunks, 'preset/passes', n), repMeans(chunks, 'preset/passes-b', n));
  const sumA = repMeans(chunks, 'preset/passes', 'sum'), sumB = repMeans(chunks, 'preset/passes-b', 'sum'), frame = repMeans(chunks, 'preset/frame', 'frame');
  // The per-pass sum is the mean of the two A/A arms, so the reference is compared with the same frame timed twice.
  const sumAB = new Map<number, number>([...sumA].filter(([k]) => sumB.has(k)).map(([k, v]) => [k, (v + sumB.get(k)!) / 2]));
  const diff = pairedBy(sumAB, frame); // frame - sum
  const frameSeries = chunks.filter((c) => c.variant === 'preset/frame').flatMap((c) => c.gpu.map((r) => r.frameMs).filter((x): x is number => x !== null));
  const sumSeries = chunks.filter((c) => c.variant === 'preset/passes').flatMap((c) => c.gpu.map((r) => r.sumMs));
  const sumMedian = seriesStat(sumSeries).median, frameMedian = seriesStat(frameSeries).median;
  const sumSd = aa.sum;
  const tol = Math.max(0.1, 0.02 * (Number.isFinite(sumMedian) ? sumMedian : 0));
  const aaConsistent = Number.isFinite(sumSd.mean) && Math.abs(sumSd.mean) + (Number.isFinite(sumSd.half) ? sumSd.half : 0) <= tol;
  // "below": the frame is longer than the sum by more than the interval (the frame holds the clear, the blit and what no pass owns); "close": the sum is at least 85% of the frame.
  const sumBelowFrame = Number.isFinite(diff.mean) && diff.mean - (Number.isFinite(diff.half) ? diff.half : 0) >= -tol;
  const ratio = frameMedian > 0 ? sumMedian / frameMedian : NaN;
  const sumClose = Number.isFinite(ratio) && ratio >= 0.85 && ratio <= 1.02;
  return { aa, frameVsSum: { ...diff, ratio, sumMedian, frameMedian }, aaConsistent, sumBelowFrame, sumClose, frameFlat: flatCheck(frameSeries), live };
}

export interface SceneRunDeps {
  now: () => number;
  log: (s: string) => void;
}

/**
 * One scene on an open page: the arms of `variantsOf` interleaved rep by rep. `presetVec` is the effect vector the preset puts in force (read once by the caller after `preparePresetJs`).
 * An arm's vector is read back after its switch and after its chunk: a shed or a preset change throws. Stops at the deadline with what it has.
 */
export async function runGpuScene(page: BuildPage, scene: string, o: GpuOptions, presetVec: GfxEffects, deadline: number, deps: SceneRunDeps): Promise<{ chunks: GpuChunk[]; stopped: string | null }> {
  const variants = variantsOf(o.check);
  const ids = variants.map((v) => v.id);
  const byId = new Map(variants.map((v) => [v.id, v]));
  const chunks: GpuChunk[] = [];
  let stopped: string | null = null;
  let inForce: 'preset' | 'none' | null = null;
  const wantVec = (e: 'preset' | 'none'): GfxEffects => (e === 'preset' ? presetVec : { ...NO_EFFECTS });
  const sameVec = (got: unknown, want: GfxEffects): boolean => { const g = got as Record<string, boolean> | undefined; return !!g && (Object.keys(want) as Array<keyof GfxEffects>).every((k) => !!g[k] === want[k]); };
  const switchTo = async (e: 'preset' | 'none'): Promise<void> => {
    if (inForce !== e) {
      const ans = (e === 'preset' ? await page.evaluate(preparePresetJs(o.preset)) : await page.evaluate(setVectorJs(wantVec(e)))) as { ok: boolean; why?: string };
      if (!ans.ok) throw new Error(`${scene}: effect switch to ${e}: ${ans.why ?? 'failed'}`);
      inForce = e;
      await page.waitForTimeout(o.settleMs);
      if (wantVec(e).grade) await waitGradeInline(page);
    }
  };
  const verify = async (e: 'preset' | 'none', when: string): Promise<void> => {
    const r = await page.evaluate(readEffectsJs()) as { ok: boolean; why?: string; active?: string; effects?: Record<string, boolean> };
    if (!r.ok || r.active === 'classic' || !sameVec(r.effects, wantVec(e))) throw new Error(`${scene}: the effects in force ${when} are not the ${e} vector (active ${r.active ?? '?'}): a shed or a preset change took them down`);
  };
  for (let rep = 0; rep <= o.reps && !stopped; rep++) {
    for (const id of armOrder(rep, ids)) {
      if (deps.now() >= deadline) { stopped = `wall-clock budget spent at ${scene} rep ${rep} ${id}`; break; }
      const v = byId.get(id)!;
      await switchTo(v.effects);
      await verify(v.effects, `before the ${id} chunk`);
      const m = await measureChunk(page, 'candidate', { chunk: o.chunk, warm: o.warm, liveTime: o.liveTime, driver: 'acgl2', gpuPass: v.timer });
      await verify(v.effects, `after the ${id} chunk`);
      if (rep > 0) chunks.push({ rep, variant: id, cpu: m.cpu, total: m.total, gpu: m.gpu ?? [], report: m.gpuReport });
    }
    if (rep > 0 && rep % 6 === 0) deps.log(`[gfx-ab] ${scene} gpu: rep ${rep}/${o.reps}`);
  }
  await page.evaluate(`(() => { const gp = window.__ac && window.__ac.acgl2 && window.__ac.acgl2.gpuPass; if (gp) gp.enable(false); return true; })()`);
  return { chunks, stopped };
}

// ---- the live window --------------------------------------------------------------------------------------------------------------------

/** Page expression: wrap sm.render with ONE TIME_ELAPSED query around the whole call, the old recorder's method, and read the results from a rAF poll. `window.__legacyGpu` holds the result. */
export const LEGACY_START_JS = `(() => {
  const ac = window.__ac; const sm = ac && ac.sceneManager; if (!sm || typeof sm.render !== 'function') return { ok: false, why: 'no sceneManager.render' };
  const gl = sm.renderer.getContext(); const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  if (!ext) return { ok: false, why: 'no EXT_disjoint_timer_query_webgl2' };
  if (window.__legacyGpu) return { ok: false, why: 'already installed' };
  const st = { ms: [], pending: [], issued: 0, disjoint: 0, stop: false, frames: 0 };
  const had = Object.prototype.hasOwnProperty.call(sm, 'render'); const orig = sm.render;
  sm.render = function () {
    let q = null;
    try { q = gl.createQuery(); gl.beginQuery(ext.TIME_ELAPSED_EXT, q); } catch (e) { q = null; }
    try { return orig.apply(this, arguments); }
    finally { if (q) { try { gl.endQuery(ext.TIME_ELAPSED_EXT); st.pending.push(q); st.issued++; } catch (e) { gl.deleteQuery(q); } } st.frames++; }
  };
  const poll = () => {
    if (st.pending.length) {
      let d = false; try { d = !!gl.getParameter(ext.GPU_DISJOINT_EXT); } catch (e) { d = true; }
      if (d) { for (const q of st.pending) st.disjoint++; }
      st.pending = st.pending.filter((q) => {
        if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) return true;
        if (!d) st.ms.push(gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6);
        gl.deleteQuery(q); return false;
      });
      if (d) st.pending = [];
    }
    if (!st.stop) requestAnimationFrame(poll);
  };
  st.restore = () => { st.stop = true; if (had) sm.render = orig; else delete sm.render; };
  window.__legacyGpu = st; requestAnimationFrame(poll);
  return { ok: true };
})()`;

export const LEGACY_STOP_JS = `(() => { const st = window.__legacyGpu; if (!st) return null; st.restore(); delete window.__legacyGpu; return { ms: st.ms, issued: st.issued, disjoint: st.disjoint, frames: st.frames }; })()`;

export const FPS_JS = `new Promise((resolve) => { let n = 0; const t0 = performance.now(); const step = () => { n++; if (performance.now() - t0 >= 1000) resolve(n * 1000 / (performance.now() - t0)); else requestAnimationFrame(step); }; requestAnimationFrame(step); })`;

/**
 * The two live windows. First the old whole-render timer (the new timer off), then the new timer in alternate mode with a ring that a 250 ms drain keeps from overflowing. Both run on the
 * game's own rAF loop (the page is in front, vsync on), so a reading that sits on the display period shows as flat here and nowhere else.
 */
export async function runLiveWindows(page: BuildPage, liveSec: number, log: (s: string) => void): Promise<LiveWindow> {
  let note = '';
  let legacy: LiveWindow['legacy'] = null, frameKind: LiveWindow['frameKind'] = null, passesKind: LiveWindow['passesKind'] = null;
  if (page.front) await page.front();
  const fps = await page.evaluate(FPS_JS) as number;
  const start = await page.evaluate(LEGACY_START_JS) as { ok: boolean; why?: string };
  if (start.ok) {
    await page.waitForTimeout(liveSec * 1000);
    await page.waitForTimeout(500);
    const r = await page.evaluate(LEGACY_STOP_JS) as { ms: number[]; issued: number; disjoint: number; frames: number } | null;
    if (r) { legacy = { frames: r.ms.length, stat: seriesStat(r.ms), flat: flatCheck(r.ms) }; note += `legacy: ${r.issued} queries, ${r.disjoint} disjoint. `; }
  } else note += `legacy window skipped: ${start.why}. `;
  const en = await page.evaluate(`(() => { const gp = window.__ac.acgl2 && window.__ac.acgl2.gpuPass; return gp ? gp.enable(true, { mode: 'alternate', capacity: 96 }) : null; })()`) as boolean | null;
  if (en) {
    await page.evaluate(`window.__ac.acgl2.gpuPass.drain()`); // records from before this window (the page's own meter may have held the timer)
    const recs: GpuRec[] = [];
    const t0 = Date.now();
    while (Date.now() - t0 < liveSec * 1000) {
      await page.waitForTimeout(250);
      const d = await page.evaluate(`window.__ac.acgl2.gpuPass.drain()`) as GpuRec[];
      recs.push(...d);
    }
    await page.waitForTimeout(300);
    recs.push(...(await page.evaluate(`window.__ac.acgl2.gpuPass.drain()`) as GpuRec[]));
    const st = await page.evaluate(`window.__ac.acgl2.gpuPass.stats()`) as GpuTimerReport;
    await page.evaluate(`window.__ac.acgl2.gpuPass.enable(false)`);
    const fr = recs.filter((r) => r.kind === 'frame' && r.frameMs !== null).map((r) => r.frameMs as number);
    const ps = recs.filter((r) => r.kind === 'passes').map((r) => r.sumMs);
    frameKind = { frames: fr.length, stat: seriesStat(fr), flat: flatCheck(fr) };
    passesKind = { frames: ps.length, sum: seriesStat(ps) };
    note += `new timer: ${st.completed} frames reported, ${st.dropped} dropped (ring full), ${st.disjoint} disjoint. `;
  } else note += 'new timer window skipped: the timer is unavailable. ';
  log(`[gfx-ab] live window: ${note}`);
  return { legacy, frameKind, passesKind, fps: Number.isFinite(fps) ? fps : null, note };
}

// ---- the report -------------------------------------------------------------------------------------------------------------------------

const two = (s: SeriesStat): string => `${fmt(s.median)} / ${fmt(s.p95)}`;

/** The plain-text report of a scene: one block per arm, then the checks. A table row is `pass median / p95 ms (n frames)`. */
export function formatGpuScene(r: GpuSceneResult): string {
  const out: string[] = [];
  out.push(`${r.scene} preset ${r.preset} at ${r.viewport ? `${r.viewport.w}x${r.viewport.h}` : 'unknown size'}, ${r.reps} reps x ${r.chunk} frames per arm, time=${r.time}${r.renderer ? `, ${r.renderer}` : ''}${r.stopped ? `  STOPPED: ${r.stopped}` : ''}`);
  for (const v of r.variants) {
    out.push(`  ${v.id}: CPU ${two(v.cpu)} ms; total (serialized CPU+GPU) ${two(v.total)} ms; ${v.gpu.frames ? `GPU sum ${two(v.gpu.sum)} ms over ${v.gpu.frames} frames` : ''}${v.gpu.frameFrames ? `GPU whole-frame ${two(v.gpu.frame)} ms over ${v.gpu.frameFrames} frames` : ''}${v.missing ? `; ${v.missing} of ${v.asked} frames not reported` : ''}${v.stepMs !== null ? `; smallest step between readings ${fmt(v.stepMs, 3)} ms` : ''}   (median / p95)`);
    for (const [name, s] of Object.entries(v.gpu.passes)) out.push(`      ${name.padEnd(16)} ${two(s).padStart(14)} ms  (${s.n} frames)`);
  }
  const c = r.check;
  if (!c) out.push('  unattributed GPU share (whole frame minus the sum of the passes: the clear, the blits between stages, the overlay, what no pass owns): not measured without --check');
  if (c) {
    out.push(`  A/A (preset/passes-b minus preset/passes, paired chunk means): sum ${fmt(c.aa.sum.mean, 3)} +/- ${fmt(c.aa.sum.half, 3)} ms over ${c.aa.sum.reps} reps; ${c.aaConsistent ? 'CONSISTENT' : 'NOT CONSISTENT'}; per pass ${Object.entries(c.aa).filter(([k]) => k !== 'sum').map(([k, p]) => `${k} ${fmt(p.mean, 3)}+/-${fmt(p.half, 3)}`).join(', ')}`);
    out.push(`  whole frame minus per-pass sum: ${fmt(c.frameVsSum.mean, 3)} +/- ${fmt(c.frameVsSum.half, 3)} ms (sum median ${fmt(c.frameVsSum.sumMedian)}, frame median ${fmt(c.frameVsSum.frameMedian)}, sum is ${fmt(c.frameVsSum.ratio * 100, 1)}% of the frame): sum below frame ${c.sumBelowFrame ? 'YES' : 'NO'}, close (85-102%) ${c.sumClose ? 'YES' : 'NO'}; whole-frame series flat: ${c.frameFlat.flat ? 'YES' : 'no'} (${c.frameFlat.note})`);
    if (c.live) {
      const l = c.live;
      out.push(`  live window (rAF loop, ${l.fps === null ? 'fps unknown' : `${fmt(l.fps, 1)} fps`}): old whole-render timer ${l.legacy ? `${two(l.legacy.stat)} ms over ${l.legacy.frames} frames, flat ${l.legacy.flat.flat ? 'YES' : 'no'} (${l.legacy.flat.note})` : 'not run'}; new whole-frame ${l.frameKind ? `${two(l.frameKind.stat)} ms over ${l.frameKind.frames} frames, flat ${l.frameKind.flat.flat ? 'YES' : 'no'} (${l.frameKind.flat.note})` : 'not run'}; new per-pass sum ${l.passesKind ? `${two(l.passesKind.sum)} ms over ${l.passesKind.frames} frames` : 'not run'}. ${l.note}`);
    }
  }
  return out.join('\n');
}
