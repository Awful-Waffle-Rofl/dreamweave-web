/**
 * texonly-live - the live checks of the three-texonly patch (docs/perf-lab.md section 6), on a build served with VITE_ACJS_URL_OVERRIDES=1.
 *
 *   AC_ATTACH=http://127.0.0.1:9352 AC_BASE=http://127.0.0.1:3223/ npx tsx tools/texonly-live.ts --scenario town-40fps --mode verify [--frames 300] [--param texonly=verify] [--label L] [--attended]
 *   npx tsx tools/texonly-live.ts --scenario town-40fps --mode pixels
 *
 *   --mode verify   the page must run `?texonly=verify` (pass `--param texonly=verify`): after the scenario's teleport and a settle, counts the patch's verify
 *                   counters over --frames frames of the running game. Exit 4 when any violation was logged; 3 when the patch never judged a draw eligible
 *                   (nothing was verified, so the run proves nothing).
 *   --mode pixels   the same pose, the switch off then on then off again, in ONE page task (nothing else moves between the renders): readPixels after each
 *                   sm.render(), the per-pixel difference of every render against the first one (gfx-ab's pixelDiffStats). An off-vs-off row is the noise floor
 *                   of the method. Exit 4 when an on render differs from an off render by any pixel, or when the on renders skipped nothing (the switch did nothing).
 * Both attach and log in like perf-ablate (it is the same session code and the same preflight; `--attended` is the owner-present minimum of 0 idle seconds).
 * Writes ~/perf-lab/probes/texonly-<mode>-<scenario>-<utc>.json. Exit codes: 0 done and clean; 10 preflight skipped; 2 preflight could not decide;
 * 64 bad arguments; 3 refused (teleport, pins, software rasteriser, nothing verified); 4 the contract failed; 1 unexpected.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { EXIT_PREFLIGHT_ERROR, EXIT_PREFLIGHT_SKIP, idleOverrideProblem } from './lib/perf-preflight.ts';
import { defaultDeps, EXIT_REFUSED, EXIT_USAGE, type PerfAblateDeps } from './perf-ablate.ts';
import { formatRenderer, readRenderer, type RendererRecord } from './lib/perf-renderer.ts';
import { pixelDiffStats } from './lib/gfx-ab-lib.ts';
import type { PixelDiffStats } from './lib/gfx-ab-lib.ts';

// tsx's keepNames wraps named functions in __name(); page code built from function source needs the shim (as tools/gfx-ab.ts).
(globalThis as unknown as { __name: (f: unknown) => unknown }).__name = (f) => f;

export const EXIT_CONTRACT = 4;
export const DEFAULT_OUT_DIR = join(homedir(), 'perf-lab', 'probes');
export const SETTLE_MS = 6000;

export interface Options { scenario: string; mode: 'verify' | 'pixels'; frames: number; label: string | null; attended: boolean; outDir: string }

export function parseArgs(argv: string[]): Options {
  const o: Options = { scenario: '', mode: 'verify', frames: 300, label: null, attended: false, outDir: DEFAULT_OUT_DIR };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = (): string => { const v = argv[++i]; if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`); return v; };
    if (a === '--scenario') o.scenario = val();
    else if (a === '--mode') { const m = val(); if (m !== 'verify' && m !== 'pixels') throw new Error(`--mode must be verify or pixels, got '${m}'`); o.mode = m; }
    else if (a === '--frames') { const n = Number(val()); if (!Number.isInteger(n) || n < 10 || n > 5000) throw new Error('--frames must be an integer from 10 to 5000'); o.frames = n; }
    else if (a === '--label') o.label = val();
    else if (a === '--out-dir') o.outDir = val();
    else if (a === '--attended') o.attended = true;
    else if (a === '--param' || a === '--attach' || a === '--preflight-ports') { if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) i++; } // read by game-session / perf-ablate from argv
    else throw new Error(`unknown argument '${a}'`);
  }
  if (!o.scenario) throw new Error('--scenario <name> is required');
  return o;
}

/** The verify window: reset the counters, let `frames` frames of the real game run, read them. Throws inside the page when the build cannot do it. */
export function verifyTask(frames: number): string {
  return `(async () => {
  const d = window.acDebug;
  if (!d || typeof d.texOnly !== 'function') throw new Error('NO_TEXONLY: acDebug.texOnly is missing (a build before the texonly switch)');
  const r0 = d.texOnly(true);
  if (!r0.patched) throw new Error('NOT_PATCHED: the bundle three is not patched');
  const fp = window.__ac && window.__ac.framePhases; if (!fp || typeof fp.frames !== 'number') throw new Error('NO_FRAMES: window.__ac.framePhases is missing');
  const f0 = fp.frames; const t0 = performance.now();
  await new Promise((resolve) => { const poll = () => { if (fp.frames >= f0 + ${frames} || performance.now() - t0 > ${Math.max(60000, frames * 400)}) resolve(undefined); else setTimeout(poll, 50); }; poll(); });
  const r = d.texOnly(false);
  return { mode: r.mode, framesRun: fp.frames - f0, elapsedMs: Math.round(performance.now() - t0), ...r };
})()`;
}

/** The pixel task: one page task, switch off x3, on x3, off, on (each followed by a synchronous sm.render and readPixels), diffs against the first off render. */
export function pixelsTask(): string {
  return `(() => {
  const pixelDiffStats = ${pixelDiffStats.toString()};
  const sm = window.__ac.sceneManager; const r = sm.renderer; const gl = r.getContext();
  if (typeof r.textureOnlySwitch !== 'boolean') throw new Error('NOT_PATCHED: the bundle three is not patched');
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const grab = () => { sm.render(); const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
  const sw0 = r.textureOnlySwitch, vf0 = r.textureOnlyVerify;
  const seq = [['off', false], ['off', false], ['off', false], ['on', true], ['on', true], ['on', true], ['off', false], ['on', true], ['off', false]];
  const caps = []; const per = [];
  try {
    r.textureOnlyVerify = false;
    r.textureOnlySwitch = false; sm.render(); // warm: whatever the first render allocates
    for (const [name, on] of seq) {
      r.textureOnlySwitch = on; r.resetTextureOnlyStats();
      const px = grab();
      per.push({ name, on, skipped: r.textureOnlyStats.skipped, full: r.textureOnlyStats.full });
      caps.push(px);
    }
  } finally { r.textureOnlySwitch = sw0; r.textureOnlyVerify = vf0; r.resetTextureOnlyStats(); }
  const base = caps[0];
  const rows = per.map((p, i) => ({ ...p, vsFirstOff: i === 0 ? null : pixelDiffStats(base, caps[i]) }));
  return { w, h, rows };
})()`;
}

export interface PixelRow { name: string; on: boolean; skipped: number; full: number; vsFirstOff: PixelDiffStats | null }
export interface PixelResult { w: number; h: number; rows: PixelRow[] }
export interface VerifyResult { mode: string; framesRun: number; elapsedMs: number; patched: boolean; skipped: number; full: number; eligibleVerified: number; violations: number; reasons: Record<string, number>; log: unknown[] }

/** Judge a pixel result (pure): problems empty means the on renders equal the off renders pixel for pixel and the switch did skip draws. */
export function judgePixels(res: PixelResult): { problems: string[]; controlMaxDiff: number; onMaxDiff: number; skippedOn: number } {
  const problems: string[] = [];
  const off = res.rows.filter((r) => !r.on && r.vsFirstOff);
  const on = res.rows.filter((r) => r.on);
  const controlMaxDiff = Math.max(0, ...off.map((r) => r.vsFirstOff!.maxDiff));
  const onMaxDiff = Math.max(0, ...on.map((r) => r.vsFirstOff!.maxDiff));
  const skippedOn = on.reduce((n, r) => n + r.skipped, 0);
  if (controlMaxDiff > 0) problems.push(`the control is not clean: two switch-off renders of the same pose differ (max channel diff ${controlMaxDiff}), so the method cannot show equality`);
  if (onMaxDiff > 0) problems.push(`a switch-on render differs from the switch-off render (max channel diff ${onMaxDiff})`);
  for (const r of on) if (r.vsFirstOff && r.vsFirstOff.hist.slice(1).some((n) => n > 0)) { problems.push(`switch-on render has ${r.vsFirstOff.hist.slice(1).reduce((a, b) => a + b, 0)} differing pixels`); break; }
  if (skippedOn === 0) problems.push('the switch-on renders skipped no draw: the switch did nothing, so the equality proves nothing');
  for (const r of res.rows) if (!r.on && r.skipped > 0) problems.push(`a switch-off render skipped ${r.skipped} draws`);
  return { problems, controlMaxDiff, onMaxDiff, skippedOn };
}

export function judgeVerify(v: VerifyResult): string[] {
  const p: string[] = [];
  if (v.mode !== 'verify') p.push(`the page ran in mode '${v.mode}', not verify (pass --param texonly=verify)`);
  if (v.violations > 0) p.push(`${v.violations} contract violation(s): ${JSON.stringify(v.log.slice(0, 5))}`);
  if (v.eligibleVerified === 0) p.push('verify judged no draw eligible: nothing was checked');
  if (v.skipped > 0) p.push(`verify mode skipped ${v.skipped} draws (it must run the full path)`);
  return p;
}

export function utcStamp(d: Date): string { return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'); }

export async function run(opts: Options, deps: PerfAblateDeps, log: (s: string) => void): Promise<number> {
  let scenario;
  try { scenario = deps.loadScenario(opts.scenario); } catch (e) { log(`[texonly-live] ${(e as Error).message}`); return EXIT_USAGE; }
  return deps.runLive(async (pre) => {
    let session: Awaited<ReturnType<PerfAblateDeps['openSession']>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const renderer: RendererRecord = await readRenderer(session.page);
      log(`[texonly-live] renderer ${formatRenderer(renderer)}`);
      if (renderer.software) { log('[texonly-live] software rasteriser: refused'); return EXIT_REFUSED; }
      const went = await deps.goto(session.page, scenario);
      if (!went.arrived || !went.report || !went.report.held) { log(`[texonly-live] ${scenario.name}: the teleport or a pin did not hold`); for (const c of went.report?.checks.filter((x) => !x.ok) ?? []) log(`  pin FAIL ${c.pin}: want ${JSON.stringify(c.want)} got ${JSON.stringify(c.got)}`); return EXIT_REFUSED; }
      await session.page.waitForTimeout(SETTLE_MS);
      const at = new Date();
      let payload: unknown; let problems: string[]; let code = 0;
      if (opts.mode === 'verify') {
        const v = (await session.page.evaluate(verifyTask(opts.frames))) as VerifyResult;
        problems = judgeVerify(v);
        log(`[texonly-live] verify ${scenario.name}: mode ${v.mode}, ${v.framesRun} frames in ${v.elapsedMs} ms, eligible-verified ${v.eligibleVerified}, full ${v.full}, skipped ${v.skipped}, violations ${v.violations}, reasons ${JSON.stringify(v.reasons)}`);
        payload = v;
        if (problems.some((x) => x.includes('violation'))) code = EXIT_CONTRACT; else if (problems.length) code = EXIT_REFUSED;
      } else {
        const px = (await session.page.evaluate(pixelsTask())) as PixelResult;
        const j = judgePixels(px);
        problems = j.problems;
        for (const r of px.rows) log(`[texonly-live] pixels ${r.name.padEnd(3)} skipped ${String(r.skipped).padStart(4)} full ${String(r.full).padStart(4)}  ${r.vsFirstOff ? `max channel diff ${r.vsFirstOff.maxDiff}, mean ${r.vsFirstOff.meanAbsDiff.toFixed(6)}` : '(reference)'}`);
        log(`[texonly-live] pixels ${scenario.name} ${px.w}x${px.h}: control max diff ${j.controlMaxDiff}, on max diff ${j.onMaxDiff}, texture-only draws in the on renders ${j.skippedOn}`);
        payload = { ...px, judged: { controlMaxDiff: j.controlMaxDiff, onMaxDiff: j.onMaxDiff, skippedOn: j.skippedOn } };
        if (problems.length) code = problems.some((x) => x.includes('differs') || x.includes('differing')) ? EXIT_CONTRACT : EXIT_REFUSED;
      }
      for (const p of problems) log(`[texonly-live] PROBLEM: ${p}`);
      const pages = await session.page.evaluate('({ href: location.search, build: document.querySelector("meta[name=build-id]") ? 1 : 0 })').catch(() => null);
      const file = { schema: 1, kind: `texonly-${opts.mode}`, at: at.toISOString(), scenario: scenario.name, label: opts.label, frames: opts.frames, renderer, search: pages, problems, result: payload, preflight: pre };
      mkdirSync(opts.outDir, { recursive: true });
      const path = join(opts.outDir, `texonly-${opts.mode}-${scenario.name}-${utcStamp(at)}.json`);
      writeFileSync(path, JSON.stringify(file, null, 2) + '\n');
      log(`[texonly-live] wrote ${path}`);
      return code;
    } finally {
      try { if (session && deps.cleanup) await deps.cleanup(session.page, scenario).catch((e: unknown) => log(`[texonly-live] crowd cleanup failed: ${(e as Error).message}`)); }
      finally { try { await session?.close(); } finally { await deps.closeOwnPages(); } }
    }
  });
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  let opts: Options;
  try { opts = parseArgs(argv); } catch (e) { log(`[texonly-live] ${(e as Error).message}`); return EXIT_USAGE; }
  if (!opts.attended) { const bad = idleOverrideProblem(); if (bad) { log(`[texonly-live] ${bad}`); return EXIT_USAGE; } }
  return run(opts, defaultDeps(log, { argv, attended: opts.attended }), log);
}

if (process.argv[1] && /texonly-live\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[texonly-live] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    if (code === EXIT_PREFLIGHT_ERROR || code === EXIT_PREFLIGHT_SKIP || code === EXIT_USAGE) process.exit(code);
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
