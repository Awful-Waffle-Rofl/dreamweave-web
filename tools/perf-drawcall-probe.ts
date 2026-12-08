/**
 * perf-drawcall-probe - a one-frame draw-call census of a perf scenario (the evidence tool behind the frame recorder's `drawCalls` / `drawCallsTotal`).
 *
 *   npx tsx tools/perf-drawcall-probe.ts --scenario <name> [--frames 3] [--attended]
 *
 * `--attended` is for the OWNER at the machine (the same meaning as perf-ablate's): the preflight's Windows-idle minimum becomes 0, every other check still runs.
 *
 * One login (as the perf account, under runLive), the scenario's own goto (its realm, prep and teleport; no spawn), then for `--frames` frames it records, for every
 * `renderer.render()` call of every `sceneManager.render()`: the renderer's own `info.render.calls` before and after the call, whether `info.autoReset` was on, the render
 * target, and the number of REAL WebGL draw calls the call issued, counted by wrapping the context's own draw methods (drawArrays, drawElements and their instanced / range
 * forms; the WEBGL_multi_draw extension's calls are counted apart, one per call). The wrappers cost time, so this is a census, never a measurement run.
 *
 * It prints per frame: the true GL draw count; what the frame recorder's OLD rule summed (the `info.render.calls` read after each render call); the delta rule's sum
 * (after - before while autoReset is off, after while it is on: three resets the counter at the start of a call only when autoReset is on, so with it off the counter is
 * CUMULATIVE since the last reset and summing the reads counts the early draws again); and the last call's read (the recorder's `drawCalls`).
 * The scenario's realm and prep stay applied afterwards: restore with the night script's RESTORE_ONLY=1 (or perf-crowd-restore --restore) when the scenario has them.
 */
import { loadScenario, gotoScenarioTask, needsLocalOnly, type PerfScenario } from './lib/perf-scenario.ts';
import { assertLocalCrowdTarget, CrowdTargetError } from './lib/crowd-spawn.ts';
import { idleOverrideProblem, runLive } from './lib/perf-preflight.ts';
import { perfLoginUrl } from './lib/perf-login-url.ts';
import { resetLiveOpts } from './perf-world-reset.ts';

export interface CensusRender { depth: number; ar: boolean; before: number; after: number; afterTris: number; gl: number; multi: number; target: string; what: string }
export interface CensusFrame { renders: CensusRender[]; glTotal: number; multiTotal: number; infoAfter: number; ar0: boolean; ar1: boolean }
export interface CensusSums {
  /** Real WebGL draw calls (the true number). */ gl: number;
  /** The recorder's old rule: the sum over OUTERMOST render calls of info.render.calls read after the call. */ oldTotal: number;
  /** The delta rule: autoReset on -> the read, off -> the read minus the count before the call; outermost calls. */ deltaTotal: number;
  /** The last render call's read (the recorder's `drawCalls`). */ last: number;
}

/** Page task: install the census (idempotent). Throws when the page has no scene manager / renderer. */
export function installCensusJs(): string {
  return `(() => {
    if (window.__drawCensus) return false;
    const ac = window.__ac; const sm = ac && ac.sceneManager;
    if (!sm || !sm.renderer) throw new Error('drawcall census: window.__ac.sceneManager has no renderer yet');
    const renderer = sm.renderer; const gl = renderer.getContext(); const info = renderer.info;
    const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
    const C = { n: 0, multi: 0, frames: [], cur: null, depth: 0, saved: [] };
    const wrap = (obj, key, make) => { C.saved.push({ obj, key, own: own(obj, key), fn: obj[key] }); obj[key] = make(obj[key]); };
    try {
      for (const n of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements']) {
        if (typeof gl[n] === 'function') wrap(gl, n, (orig) => function () { C.n++; return orig.apply(this, arguments); });
      }
      const mdx = gl.getExtension('WEBGL_multi_draw');
      if (mdx) for (const n of ['multiDrawArraysWEBGL', 'multiDrawElementsWEBGL', 'multiDrawArraysInstancedWEBGL', 'multiDrawElementsInstancedWEBGL']) {
        if (typeof mdx[n] === 'function') wrap(mdx, n, (orig) => function () { C.multi++; return orig.apply(this, arguments); });
      }
      wrap(renderer, 'render', (orig) => function (scene) {
        const r = { depth: C.depth, ar: info.autoReset === true, before: info.render.calls, nBefore: C.n, mBefore: C.multi, target: renderer.getRenderTarget() ? 'RT' : 'canvas', what: String((scene && (scene.name || scene.type)) || '?') };
        C.depth++;
        try { return orig.apply(this, arguments); }
        finally {
          C.depth--; r.after = info.render.calls; r.afterTris = info.render.triangles; r.gl = C.n - r.nBefore; r.multi = C.multi - r.mBefore;
          delete r.nBefore; delete r.mBefore; if (C.cur) C.cur.renders.push(r);
        }
      });
      let sdepth = 0;
      wrap(sm, 'render', (orig) => function () {
        if (sdepth > 0) return orig.apply(this, arguments);
        sdepth++; C.cur = { renders: [], nBefore: C.n, mBefore: C.multi, ar0: info.autoReset === true };
        try { return orig.apply(this, arguments); }
        finally {
          const f = C.cur; C.cur = null; sdepth--;
          f.glTotal = C.n - f.nBefore; f.multiTotal = C.multi - f.mBefore; f.infoAfter = info.render.calls; f.ar1 = info.autoReset === true; delete f.nBefore; delete f.mBefore;
          C.frames.push(f);
        }
      });
    } catch (e) { for (let i = C.saved.length - 1; i >= 0; i--) { const s = C.saved[i]; if (s.own) s.obj[s.key] = s.fn; else delete s.obj[s.key]; } throw e; }
    window.__drawCensus = C;
    return true;
  })()`;
}

/** Page task: how many frames the census holds. */
export function censusCountJs(): string { return '(window.__drawCensus ? window.__drawCensus.frames.length : -1)'; }

/** Page task: take the frames and put everything back as it was (own property restored, or deleted when there was none). */
export function takeCensusJs(): string {
  return `(() => {
    const C = window.__drawCensus; if (!C) return null;
    for (let i = C.saved.length - 1; i >= 0; i--) { const s = C.saved[i]; if (s.own) s.obj[s.key] = s.fn; else delete s.obj[s.key]; }
    delete window.__drawCensus; return C.frames;
  })()`;
}

/** The sums of one census frame (the three rules and the true count); only OUTERMOST render calls (depth 0) count toward the recorder's two rules. */
export function censusSums(f: CensusFrame): CensusSums {
  const top = f.renders.filter((r) => r.depth === 0);
  const delta = (r: CensusRender): number => (r.ar ? r.after : r.after - r.before);
  return {
    gl: f.glTotal,
    oldTotal: top.reduce((n, r) => n + r.after, 0),
    deltaTotal: top.reduce((n, r) => n + delta(r), 0),
    last: f.renders.length ? f.renders[f.renders.length - 1].after : 0,
  };
}

export function formatCensus(name: string, frames: readonly CensusFrame[]): string[] {
  const out: string[] = [`drawcall census ${name}: ${frames.length} frame(s)`];
  frames.forEach((f, i) => {
    const s = censusSums(f);
    out.push(`frame ${i + 1}: true GL draws ${s.gl} (+${f.multiTotal} multi-draw calls) | old recorder rule (sum of reads) ${s.oldTotal} | delta rule (sum of increments) ${s.deltaTotal} | last read (drawCalls) ${s.last} | info.calls at sceneManager.render exit ${f.infoAfter}`);
    f.renders.forEach((r, j) => out.push(`  render ${String(j + 1).padStart(2)} depth ${r.depth} ${r.target.padEnd(6)} autoReset ${r.ar ? 'on ' : 'off'} ${r.what.padEnd(14)} info.calls ${String(r.before).padStart(6)} -> ${String(r.after).padStart(6)} (delta ${String(r.ar ? r.after : r.after - r.before).padStart(5)}) GL draws ${r.gl}${r.multi ? ` + ${r.multi} multi` : ''}`));
  });
  return out;
}

const argv = process.argv.slice(2);
const arg = (k: string): string | undefined => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };

async function run(s: PerfScenario, frames: number): Promise<number> {
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const url = await perfLoginUrl('perf-drawcall-probe');
  if (needsLocalOnly(s)) assertLocalCrowdTarget(url);
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'perf-drawcall-probe', needsStaff: true, viewport: { width: 1568, height: 775 }, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  try {
    const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
    const { arrived, report, realmError } = await gotoScenarioTask(pp, s, { spawn: false });
    if (!arrived || !report) { console.error(`[perf-drawcall-probe] ${s.name}: ${realmError ?? 'the teleport never reached its target'}`); return 3; }
    await page.evaluate(installCensusJs());
    const want = frames + 2; // the first two frames after installing are warm-up and dropped
    for (let i = 0; i < 200 && (await page.evaluate(censusCountJs()) as number) < want; i++) await page.waitForTimeout(50);
    const all = (await page.evaluate(takeCensusJs())) as CensusFrame[] | null;
    if (!all || all.length < want) { console.error(`[perf-drawcall-probe] only ${all?.length ?? 0} frame(s) recorded`); return 1; }
    for (const l of formatCensus(s.name, all.slice(2, 2 + frames))) console.log(l);
    return 0;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

async function main(): Promise<number> {
  const attended = argv.includes('--attended');
  if (!attended) { const idleBad = idleOverrideProblem(); if (idleBad) { console.error(`perf-drawcall-probe: ${idleBad}`); return 2; } }
  const name = arg('--scenario');
  const frames = Number(arg('--frames') ?? 3);
  if (!name || !Number.isInteger(frames) || frames < 1 || frames > 30) { console.error('usage: perf-drawcall-probe --scenario <name> [--frames 1..30] [--attended]'); return 2; }
  const s = loadScenario(name); // a bad name fails before the preflight and the lock
  try { return await runLive(() => run(s, frames), { ...resetLiveOpts(), ...(attended ? { idleMinSecs: 0 } : {}) }); }
  catch (e) { if (e instanceof CrowdTargetError) { console.error(`perf-drawcall-probe: refused: ${e.message}`); return 2; } throw e; }
}

if (process.argv[1] && /perf-drawcall-probe\.ts$/.test(process.argv[1])) main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
