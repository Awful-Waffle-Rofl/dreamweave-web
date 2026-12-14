/**
 * The three-free acgl2 A/B: a PARENT build against a CANDIDATE build, both with acgl2 alone (`acgl2-threeoff`: three renders nothing), measured in ONE job on ONE machine.
 * The reference is a build, not three.js, so the verification survives three's removal. Statistics: tools/lib/acgl2-verify-lib.ts (the acgl2 verdict's pairedDelta and t bound,
 * a "not worse than parent within a tolerance" rule instead of "strictly faster"); drivers: tools/lib/acgl2-verify-run.ts; docs/acgl2-verify.md has the method and the limits.
 *
 *   sim submit --class batch --no-page --account simb01 --account simb02 --mem 5 --budget 60m --source worktree:<abs path> --repo dreamweave-web --pull runs-acgl2 \
 *     -- bash tools/acgl2-verify-ab.sh --parent "$(cat ab-parent.sha)" -- --mode perf --scenario eastham-square --label verify-eastham
 *
 * The wrapper (tools/acgl2-verify-ab.sh) serves the PARENT tree and this (candidate) tree with two Vite servers and sets AC_BASE_PARENT / AC_BASE_CANDIDATE; everything after its `--` is this tool's:
 *   --mode perf|pixels|both   (default perf; pixels is a GALLERY, not a verdict)
 *   --scenario <name>         the perf scene (default eastham-square); --scenarios a,b the pixel scenes (default: the perf scene)
 *   --reps 96 --chunk 100 --warm 20   perf: reps are paired chunks (rounded up to a whole number per round); every chunk is `chunk` frames after `warm` unmeasured ones
 *   --rounds 2                2 (default) swaps which page hosts which build after the first half, so the page offset cancels IF it is the same in both logins; 4, 6 ... (even) log in afresh each round and swap each
 *                             round, and widen the bound with the between-round variance of the offset; 1 keeps the pages (no crossover)
 *   --tolerance-ms 0.3        per column; --tolerance-cpu-ms / --tolerance-total-ms / --tolerance-gpu-ms override one
 *   --time frozen|live        frozen (default): the clock, Math.random and camera held inside each chunk. live: the page clock runs (animation steps; the page is spent afterwards)
 *   --views 6 --sweep-deg 360 --hold-ms 2500   pixels: yaw views per scene, the sweep, the camera settle before each capture
 *   --max-diff-px 0           pixels: the gallery marks a view with more differing pixels than this (it does not set the exit code)
 *   --budget-min 40 --label L --runs-dir runs-acgl2
 *
 * Perf needs TWO accounts (`--account` twice on the sim job: AC_ACCOUNT and AC_ACCOUNT_2); pixels use the first only, one build after the other.
 * Exit: 0 pass, 4 the candidate is worse (a perf column's upper bound over its tolerance), 3 not judged (too few reps, the budget ran out), 2 usage. Pixel results never set the exit code.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import { LIVE_VIEWPORT, ablateGameUrl, defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { gotoFailureText, needsLocalOnly, type PerfScenario } from './lib/perf-scenario.ts';
import { armMean, foldExit, formatPerfVerdict, formatPixelGallery, formatPixelPairs, perfExitCode, DEFAULT_REPS, DEFAULT_TOLERANCE_MS, type Column } from './lib/acgl2-verify-lib.ts';
import { redactAll } from './lib/acgl2-verify-redact.ts';
import { runPerf, runPixels, type Build, type BuildPage } from './lib/acgl2-verify-run.ts';
import type { Host } from './lib/acgl2-verify-lib.ts';

export interface VerifyArgs {
  mode: 'perf' | 'pixels' | 'both'; scenario: string; scenarios: string[]; reps: number; chunk: number; warm: number; rounds: number; time: 'frozen' | 'live';
  toleranceMs: Partial<Record<Column, number>>; views: number; sweepDeg: number; holdMs: number; maxDiffPx: number; budgetMin: number; label: string; runsDir: string;
}

/** Parses this tool's argv (pure, so a test pins the defaults and the refusals). Throws a one-line message on bad input. */
export function parseVerifyArgs(argv: readonly string[]): VerifyArgs {
  const get = (name: string, dflt: string): string => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt; };
  const num = (name: string, dflt: number, min: number): number => { const v = Number(get(name, String(dflt))); if (!Number.isFinite(v) || v < min) throw new Error(`--${name} must be a number >= ${min}`); return v; };
  const mode = get('mode', 'perf');
  if (mode !== 'perf' && mode !== 'pixels' && mode !== 'both') throw new Error('--mode is perf, pixels or both');
  const time = get('time', 'frozen');
  if (time !== 'frozen' && time !== 'live') throw new Error('--time is frozen or live');
  const rounds = num('rounds', 2, 1);
  if (!Number.isInteger(rounds) || (rounds !== 1 && (rounds % 2 !== 0 || rounds > 12))) throw new Error('--rounds is 1 or an even number up to 12 (a fresh login per round, the builds swap pages each round)');
  const scenario = get('scenario', 'eastham-square');
  const tol = num('tolerance-ms', DEFAULT_TOLERANCE_MS, 0);
  const toleranceMs: Partial<Record<Column, number>> = { cpu: tol, total: tol, gpu: tol };
  for (const c of ['cpu', 'total', 'gpu'] as const) if (argv.includes(`--tolerance-${c}-ms`)) toleranceMs[c] = num(`tolerance-${c}-ms`, tol, 0);
  const label = get('label', `verify-${scenario}`);
  if (!/^[A-Za-z0-9._-]+$/.test(label)) throw new Error('--label may hold letters, digits, dot, underscore and hyphen only');
  return {
    mode, scenario, scenarios: get('scenarios', scenario).split(',').map((s) => s.trim()).filter(Boolean), reps: num('reps', DEFAULT_REPS, 2), chunk: num('chunk', 100, 1), warm: num('warm', 20, 0), rounds, time,
    toleranceMs, views: num('views', 6, 1), sweepDeg: num('sweep-deg', 360, 0), holdMs: num('hold-ms', 2500, 0), maxDiffPx: num('max-diff-px', 0, 0), budgetMin: num('budget-min', 50, 1), label, runsDir: resolve(get('runs-dir', 'runs-acgl2')),
  };
}

interface Account { name: string; password: string | undefined }

function accountsOf(env: NodeJS.ProcessEnv): Record<Host, Account | null> {
  const pick = (nameKey: string, secretKey: string): Account | null => (env[nameKey] ? { name: env[nameKey], password: env[secretKey] } : null);
  return { A: pick('AC_ACCOUNT', 'AC_PASSWORD'), B: pick('AC_ACCOUNT_2', 'AC_PASSWORD_2') };
}

function pngOf(rgba: Buffer, w: number, h: number, flipRows: boolean): Buffer {
  const img = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) rgba.copy(img.data, (flipRows ? h - 1 - y : y) * w * 4, y * w * 4, (y + 1) * w * 4);
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
  return PNG.sync.write(img);
}

async function main(): Promise<number> {
  let args: VerifyArgs;
  try { args = parseVerifyArgs(process.argv.slice(2)); } catch (e) { console.error(`[verify] ${redactAll((e as Error).message)}`); return 2; }
  const log = (s: string): void => { console.error(redactAll(s)); };
  const bases: Record<Build, string | undefined> = { parent: process.env.AC_BASE_PARENT, candidate: process.env.AC_BASE_CANDIDATE };
  if (!bases.parent || !bases.candidate) { log('[verify] AC_BASE_PARENT and AC_BASE_CANDIDATE are not set: run this through tools/acgl2-verify-ab.sh (it serves both builds)'); return 2; }
  const accounts = accountsOf(process.env);
  if (!accounts.A) { log('[verify] AC_ACCOUNT is not set (the sim job gives it)'); return 2; }
  if ((args.mode === 'perf' || args.mode === 'both') && !accounts.B) { log('[verify] perf needs two accounts: submit the sim job with --account twice (AC_ACCOUNT_2 is not set)'); return 2; }
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  let perfScenario: PerfScenario;
  const pixelScenarios: PerfScenario[] = [];
  try {
    perfScenario = deps.loadScenario(args.scenario);
    for (const n of args.scenarios) pixelScenarios.push(deps.loadScenario(n));
  } catch (e) { log(`[verify] ${(e as Error).message}`); return 2; }
  if ([perfScenario, ...pixelScenarios].some((s) => needsLocalOnly(s))) { log('[verify] a scenario that spawns a crowd or runs prep is refused: two logins would each need its own cleanup'); return 2; }
  const dir = join(args.runsDir, args.label);
  mkdirSync(dir, { recursive: true });
  const parentSha = process.env.ACGL2_VERIFY_PARENT_SHA ?? 'unknown', candidateSha = process.env.ACGL2_VERIFY_CANDIDATE_SHA ?? 'unknown';
  const startedAt = Date.now();
  const budgetMs = args.budgetMin * 60_000;

  /** One logged-in page of `build`, in `scenario`, as the pixel twin and the A/B prepare theirs: goto, settle, find the game loop, build acgl2. The URL carries the login: never logged. */
  const openBuild = async (scenario: PerfScenario, build: Build, host: Host): Promise<BuildPage> => {
    const acct = accounts[host]!;
    const env: NodeJS.ProcessEnv = { ...process.env, AC_BASE: bases[build], AC_ACCOUNT: acct.name };
    if (acct.password !== undefined) env.AC_PASSWORD = acct.password; else delete env.AC_PASSWORD;
    delete env.AC_URL;
    const url = await ablateGameUrl(scenario.pins, env, process.argv.slice(2));
    const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
    const { browser, page } = await enterWorld({ url, role: 'perf', cb: `verify-${build}`, needsStaff: true, timing: true, viewport: LIVE_VIEWPORT, ...sessionArgs() });
    closeOwnPageWithBrowser(browser, page);
    const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
    const bp: BuildPage = { ...pp, front: async () => { await page.bringToFront().catch(() => undefined); }, close: async () => { await page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined); await browser.close().catch(() => undefined); } };
    try {
      const went = await deps.goto(pp, scenario);
      if (!went.arrived || !went.report || !went.report.held) throw new Error(`${build} (page ${host}): ${gotoFailureText(went)}`);
      await page.waitForTimeout(8000);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) throw new Error(`${build}: ${inst.why}`);
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) throw new Error(`${build}: game loop not found`);
      const built = await prebuildAcgl2(pp, log);
      if (built !== 'built') throw new Error(`${build}: acgl2 not built (the build predates acgl2, or it did not finish)`);
    } catch (e) { await bp.close(); throw e; }
    log(`[verify] ${build} ready on page ${host} (${build === 'parent' ? parentSha : candidateSha})`);
    return bp;
  };

  return deps.runLive(async () => {
    let exit = 0;
    const note = (code: number, source: 'perf' | 'pixels'): void => { exit = foldExit(exit, code, source); };
    try {
      if (args.mode === 'perf' || args.mode === 'both') {
        const res = await runPerf((host, build) => openBuild(perfScenario, build, host), { reps: args.reps, chunk: args.chunk, warm: args.warm, liveTime: args.time === 'live', rounds: args.rounds, budgetMs, toleranceMs: args.toleranceMs }, log);
        const code = perfExitCode(res.verdict);
        writeFileSync(join(dir, 'verify-perf.json'), JSON.stringify({ scenario: args.scenario, parent: parentSha, candidate: candidateSha, time: args.time, chunk: args.chunk, warm: args.warm, rounds: res.rounds, at: new Date().toISOString(), verdict: res.verdict, stopped: res.stopped, chunks: res.records }) + '\n');
        console.log(`${args.scenario} (${args.label}, ${args.time} time): parent ${parentSha} vs candidate ${candidateSha}, acgl2-threeoff both, ${res.records.length / 2} paired reps x ${args.chunk} frames\n`);
        console.log(`parent CPU ${armMean(res.records, 'parent', 'cpu').toFixed(2)} ms, CPU+sync ${armMean(res.records, 'parent', 'total').toFixed(2)} ms; candidate CPU ${armMean(res.records, 'candidate', 'cpu').toFixed(2)} ms, CPU+sync ${armMean(res.records, 'candidate', 'total').toFixed(2)} ms\n`);
        console.log(formatPerfVerdict(res.verdict, `${args.scenario} ${args.time}`));
        note(code, 'perf');
      }
      if ((args.mode === 'pixels' || args.mode === 'both') && Date.now() - startedAt < budgetMs) {
        const byName = new Map(pixelScenarios.map((s) => [s.name, s] as const));
        const res = await runPixels((build, scene) => openBuild(byName.get(scene)!, build, 'A'), { scenes: args.scenarios, views: args.views, warm: args.warm, holdMs: args.holdMs, sweepRad: (args.sweepDeg * Math.PI) / 180, maxDifferingPixels: args.maxDiffPx }, log);
        const summaries = res.pairs.map((p) => ({ scene: p.scene, view: p.view, yawRad: p.yawRad, w: p.w, h: p.h, trusted: p.trusted, diffPx: p.diff.n, maxD: p.diff.maxD, bbox: p.diff.bbox, why: p.why }));
        for (const p of res.pairs) if (p.diff.n > args.maxDiffPx) {
          const a = res.shots.parent.find((s) => s.scene === p.scene && s.view === p.view)!.capture, b = res.shots.candidate.find((s) => s.scene === p.scene && s.view === p.view)?.capture;
          if (!b || a.w !== b.w || a.h !== b.h) continue;
          const ab = Buffer.from(a.b64, 'base64'), bb = Buffer.from(b.b64, 'base64'), db = Buffer.alloc(ab.length);
          for (let i = 0; i < ab.length; i += 4) { const d = ab[i] !== bb[i] || ab[i + 1] !== bb[i + 1] || ab[i + 2] !== bb[i + 2] || ab[i + 3] !== bb[i + 3]; db[i] = d ? 255 : ab[i] >> 2; db[i + 1] = d ? 0 : ab[i + 1] >> 2; db[i + 2] = d ? 0 : ab[i + 2] >> 2; db[i + 3] = 255; }
          const stem = `pixels-${p.scene}-view${p.view}`;
          writeFileSync(join(dir, `${stem}-parent.png`), pngOf(ab, a.w, a.h, true)); writeFileSync(join(dir, `${stem}-candidate.png`), pngOf(bb, a.w, a.h, true)); writeFileSync(join(dir, `${stem}-diff.png`), pngOf(db, a.w, a.h, true));
        }
        writeFileSync(join(dir, 'verify-pixels.json'), JSON.stringify({ parent: parentSha, candidate: candidateSha, views: args.views, sweepDeg: args.sweepDeg, maxDiffPx: args.maxDiffPx, at: new Date().toISOString(), control: res.control, verdict: res.verdict, pairs: summaries }) + '\n');
        console.log(`\npixels GALLERY (${args.label}): parent ${parentSha} vs candidate ${candidateSha}, acgl2-threeoff both, clock and Math.random pinned in the frame\n\n${formatPixelPairs(res.pairs)}\n\n${formatPixelGallery(res.verdict)}`);
        note(res.verdict.exitCode, 'pixels');
      } else if (args.mode !== 'perf') { log('[verify] pixels skipped: the wall-clock budget was spent by the perf half (the gallery is not a verdict, so the exit code is unchanged)'); }
    } finally { await deps.closeOwnPages(); }
    return exit;
  });
}

if (process.argv[1] && /acgl2-verify-ab\.ts$/.test(process.argv[1])) {
  void main().catch((e: unknown) => { console.error(`[verify] ${redactAll((e as Error).stack ?? String(e))}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
