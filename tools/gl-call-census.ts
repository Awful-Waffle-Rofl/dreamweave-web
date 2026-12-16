/**
 * gl-call-census - WebGL calls per frame by function name, split into calls made while drawing server-object parts and everything else.
 *
 *   AC_ATTACH=http://127.0.0.1:9345 npx tsx tools/gl-call-census.ts --scenario town-40fps [--frames 120] [--param objbatch=0] [--attended] [--out-dir D] [--json]
 *   npx tsx tools/gl-call-census.ts --help
 *   --browser edge|firefox (env AC_BROWSER, default edge) and --attach-bidi <ws url> (env AC_ATTACH_BIDI): `firefox` takes the census in the lab Firefox over BiDi
 *   (tools/perf-firefox.ts start; tools/lib/perf-session-firefox.ts). A page whose performance.now() step is over 100 us is refused (exit 3). The census file then carries
 *   `browser: {name, version}` and `timerStepUs`; an Edge run's file is unchanged.
 *
 * Attaches to a running game the way perf-ablate does (game-session's enterWorld, AC_ATTACH or --attach), reaches the scenario spot through
 * perf-scenario's gotoScenarioTask (the one pin implementation), injects the page instrument (tools/lib/gl-call-census.ts), records --frames frames,
 * restores every wrapped method, and writes <out-dir>/gl-census-<utc>.json (default ~/perf-lab/probes) plus a printed table.
 * Counts are context, never cost (docs/perf-lab.md section 1): they explain a CPU profile's submit time, they do not measure it. Run two
 * sessions that differ in one `--param` (for example `objbatch=0` and the default) to compare what the flag changes.
 *
 * Exit codes (the perf-lab convention): 0 done; 10 preflight skipped; 2 preflight could not decide; 64 bad arguments or unknown scenario;
 * 3 the teleport never landed or a pin did not hold; 1 an unexpected failure; 75 another tool holds the account (game-session).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { formatCensus, glCensusTask, type GlCensusResult } from './lib/gl-call-census.ts';
import { EXIT_PREFLIGHT_ERROR, EXIT_PREFLIGHT_SKIP, idleOverrideProblem } from './lib/perf-preflight.ts';
import { liveRunner, preflightPorts, preflightPortsFlag } from './perf-ablate.ts';
import { formatRenderer, readRenderer, type RendererRecord } from './lib/perf-renderer.ts';
import type { OpenFirefoxPerfSession } from './lib/perf-session-firefox.ts';
import { BrowserArgError, BrowserSessionError, attachBidiFrom, browserFrom, firefoxScenarioProblem, type BrowserIdentity, type BrowserName } from './lib/perf-browser.ts';
import { gotoScenarioTask, loadScenario, type PerfPage, type PerfScenario } from './lib/perf-scenario.ts';

export const DEFAULT_OUT_DIR = join(homedir(), 'perf-lab', 'probes');
export const DEFAULT_FRAMES = 120;
export const EXIT_USAGE = 64;
export const EXIT_REFUSED = 3;
/** The page had no acgl2 executor, so every call landed in `frame` and the objects bucket says nothing: the file is written, the run is not a success. */
export const EXIT_NO_ATTRIBUTION = 4;

export interface CensusOptions { scenario: string; frames: number; outDir: string; json: boolean; attended: boolean; params: string[]; /** `--browser` / AC_BROWSER (parseArgs always sets it; absent in a hand-built object means edge). */ browser?: BrowserName }

export const USAGE = [
  'usage: gl-call-census --scenario <name> [--frames 120] [--param k=v]... [--attach [endpoint]] [--browser edge|firefox] [--attach-bidi ws://...] [--attended] [--out-dir D] [--json] | --help',
  '  --scenario   a perf-lab/scenarios name (the spot the census is taken at)',
  '  --frames     frames to record (default 120)',
  '  --param      URL parameter passed to the game page (repeatable), for example --param objbatch=0',
  '  --attach     attach to a running Edge (default: AC_ATTACH), like perf-ablate',
  '  --browser    edge (default, env AC_BROWSER) or firefox: the lab Firefox from tools/perf-firefox.ts, over BiDi',
  '  --attach-bidi the lab Firefox\'s BiDi endpoint (default: AC_ATTACH_BIDI, else ws://127.0.0.1:9346/session)',
  '  --attended   the owner is at the machine: the preflight idle minimum is 0',
  '  --out-dir    where gl-census-<utc>.json goes (default ~/perf-lab/probes)',
  '  --json       print the result JSON instead of the table',
];

/** Parse argv. Throws a one-line message on bad input. `--param` and `--attach` are also read by game-session (paramArgs / sessionArgs). */
export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): CensusOptions {
  const flags = new Map<string, string | true>();
  const params: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument '${a}'`);
    const key = a.slice(2);
    if (['json', 'attended', 'help'].includes(key)) { flags.set(key, true); continue; }
    if (!['scenario', 'frames', 'out-dir', 'param', 'attach', 'attach-bidi', 'browser', 'gpu', 'preflight-ports'].includes(key)) throw new Error(`unknown flag '${a}'`);
    const v = argv[i + 1];
    if (key === 'gpu') continue;
    if (key === 'attach' || key === 'attach-bidi') { if (v !== undefined && !v.startsWith('--')) i++; continue; }
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
    i++;
    if (key === 'param') { params.push(v); continue; }
    if (key === 'preflight-ports' || key === 'browser') continue;
    flags.set(key, v);
  }
  preflightPortsFlag(argv);
  let browser: BrowserName;
  try { browser = browserFrom(argv, env); attachBidiFrom(argv, env); } catch (e) { if (e instanceof BrowserArgError) throw new Error(e.message); throw e; }
  const scenario = flags.get('scenario');
  if (typeof scenario !== 'string') throw new Error('--scenario <name> is required');
  const raw = flags.get('frames');
  const frames = raw === undefined ? DEFAULT_FRAMES : Number(raw);
  if (!Number.isInteger(frames) || frames < 1 || frames > 3600) throw new Error(`--frames must be an integer from 1 to 3600, got '${String(raw)}'`);
  return { scenario, frames, outDir: typeof flags.get('out-dir') === 'string' ? resolve(flags.get('out-dir') as string) : DEFAULT_OUT_DIR, json: flags.get('json') === true, attended: flags.get('attended') === true, params, browser };
}

export interface CensusFile {
  schema: 1;
  kind: 'gl-census';
  at: string;
  scenario: string;
  params: string[];
  frames: number;
  renderer: RendererRecord;
  notes: string[];
  result: GlCensusResult;
  /** A Firefox-lane run only (absent for Edge, so an Edge census file is unchanged): the browser and its version, and the performance.now() step the timer check measured (us). */
  browser?: BrowserIdentity;
  timerStepUs?: number;
}

export const NOTES = [
  'counts are context, never cost (docs/perf-lab.md): they explain a CPU profile, they do not measure one.',
  'objects = calls made while acgl2\'s executor runs OBJECT records (a part row in the dynamic band on a mesh or cell pipeline: server objects, the items they hold, and default-animation statics, which the band also holds) outside the caster pass; shadow = every call inside Acgl2.drawShadowCasters (any record); frame = everything else (terrain, scenery, statics, sky, particles, UI). Each run of one kind is issued as its own executor call, so a multi-draw run is cut at a bucket boundary.',
  'multi-draw runs are submitted through the WEBGL_multi_draw extension object: its methods are wrapped too (extensionsWrapped in the result). One multiDraw call submits many sub-draws, so `draws` counts calls, not GPU draws.',
  'a frame is the span between two requestAnimationFrame callbacks of the census, so it holds one game frame only when the game draws once per rAF.',
];

/** `2026-12-05T10:11:12.345Z` -> `20261205T101112Z`. */
export function utcStamp(d: Date): string { return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'); }

/** The URL the session loads: the perf account's login URL, diag and debug on (window.__ac), the scenario's pins, then the user's --param values. */
export async function censusGameUrl(pins: PerfScenario['pins'], env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv.slice(2)): Promise<string> {
  const { gameUrl, paramArgs, withToolDiagnostics } = await import('./lib/game-session.ts');
  const base = gameUrl({ role: 'perf', cb: 'gl-census', params: [], env });
  const params = withToolDiagnostics(base, [['debug', '1'], ['degmul', String(pins.degmul)], ['renderAdapt', String(pins.renderAdapt)], ...paramArgs(argv)]);
  return gameUrl({ role: 'perf', cb: 'gl-census', params, env });
}

export interface CensusDeps {
  openSession: (s: PerfScenario) => Promise<{ page: PerfPage; close(): Promise<void>; browser?: BrowserIdentity; timerStepUs?: number }>;
  closeOwnPages: () => Promise<void>;
  loadScenario: (name: string) => PerfScenario;
  goto: typeof gotoScenarioTask;
  runLive: ReturnType<typeof liveRunner>;
  now: () => Date;
  log: (s: string) => void;
}

async function openFirefoxSession(s: PerfScenario, attach: string | null, open: OpenFirefoxPerfSession | undefined, env: NodeJS.ProcessEnv, argv: string[]): Promise<Awaited<ReturnType<CensusDeps['openSession']>>> {
  const url = await censusGameUrl(s.pins, env, argv);
  const openFirefoxPerfSession = open ?? (await import('./lib/perf-session-firefox.ts')).openFirefoxPerfSession;
  const ff = await openFirefoxPerfSession({ url, cb: 'gl-census', viewport: { width: 1568, height: 775 }, attach });
  return { page: ff.page, close: ff.close, browser: ff.browser, timerStepUs: ff.timerStepUs };
}

async function openLiveSession(s: PerfScenario): Promise<{ page: PerfPage; close(): Promise<void> }> {
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const url = await censusGameUrl(s.pins);
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'gl-census', needsStaff: true, timing: true, viewport: { width: 1568, height: 775 }, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  return { page: { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) }, close: async () => { await browser.close().catch(() => undefined); } };
}

export function defaultDeps(log: (s: string) => void, argv: string[], attended: boolean, env: NodeJS.ProcessEnv = process.env, openFirefox?: OpenFirefoxPerfSession): CensusDeps {
  const firefox = browserFrom(argv, env) === 'firefox';
  const attachBidi = firefox ? attachBidiFrom(argv, env) : null;
  return {
    openSession: firefox ? (s) => openFirefoxSession(s, attachBidi, openFirefox, env, argv) : openLiveSession,
    closeOwnPages: async () => { const { closeOwnPages } = await import('./lib/game-session.ts'); await closeOwnPages(); },
    loadScenario: (n) => loadScenario(n), goto: gotoScenarioTask,
    runLive: liveRunner({ ports: preflightPorts(argv, env), ...(attended ? { idleMinSecs: 0 } : {}), ...(firefox ? { recordFirefoxProcesses: true } : {}) }),
    now: () => new Date(), log,
  };
}

export interface CensusOutcome { file: CensusFile | null; path: string | null; exitCode: number }

export async function runCensus(opts: CensusOptions, deps: CensusDeps): Promise<CensusOutcome> {
  let scenario: PerfScenario;
  try { scenario = deps.loadScenario(opts.scenario); } catch (e) { deps.log(`[gl-census] ${(e as Error).message}`); return { file: null, path: null, exitCode: EXIT_USAGE }; }
  // The Firefox lane has no CPU throttle: refuse before the lock and the preflight (exit 64).
  const laneProblem = opts.browser === 'firefox' ? firefoxScenarioProblem([scenario]) : null;
  if (laneProblem) { deps.log(`[gl-census] ${laneProblem}`); return { file: null, path: null, exitCode: EXIT_USAGE }; }
  let out = null as { file: CensusFile; path: string } | null; // assigned inside the callback below
  const code = await deps.runLive(async () => {
    let session: Awaited<ReturnType<CensusDeps['openSession']>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const went = await deps.goto(session.page, scenario);
      if (!went.arrived || !went.report) { deps.log(`[gl-census] ${scenario.name}: the teleport never reached its target cell and position`); return EXIT_REFUSED; }
      for (const c of went.report.checks.filter((x) => !x.ok)) deps.log(`[gl-census] pin FAIL ${c.pin}: want ${JSON.stringify(c.want)} got ${JSON.stringify(c.got)}`);
      if (!went.report.held) { deps.log(`[gl-census] ${scenario.name}: a pin did not hold`); return EXIT_REFUSED; }
      const renderer = await readRenderer(session.page);
      deps.log(`[gl-census] renderer ${formatRenderer(renderer)}; recording ${opts.frames} frames`);
      const result = (await session.page.evaluate(glCensusTask(opts.frames))) as GlCensusResult;
      const at = deps.now();
      const file: CensusFile = {
        schema: 1, kind: 'gl-census', at: at.toISOString(), scenario: scenario.name, params: opts.params, frames: opts.frames, renderer, notes: NOTES, result,
        ...(session.browser ? { browser: session.browser } : {}), ...(session.timerStepUs !== undefined ? { timerStepUs: session.timerStepUs } : {}),
      };
      mkdirSync(opts.outDir, { recursive: true });
      const path = join(opts.outDir, `gl-census-${utcStamp(at)}.json`);
      writeFileSync(path, JSON.stringify(file, null, 2) + '\n');
      deps.log(`[gl-census] wrote ${path}`);
      out = { file, path };
      if (!result.attribution?.executor) { deps.log(`[gl-census] ${scenario.name}: no acgl2 executor on the page, so no call was attributed to objects (every call is in frame): not a usable census`); return EXIT_NO_ATTRIBUTION; }
      return 0;
    } catch (e) {
      // The lab Firefox did not answer or its session is held (closed already), or the timer check refused the page: the perf-lab code the session error carries.
      if (e instanceof BrowserSessionError) { deps.log(`[gl-census] ${scenario.name}: ${e.message}`); return e.exitCode; }
      throw e;
    } finally {
      try { await session?.close(); } finally { await deps.closeOwnPages(); }
    }
  });
  // Only a body that returned 0 (the file was written) yields a file; a skip (10), an error (2) or a refusal (3) never does.
  return { file: code === 0 ? out?.file ?? null : null, path: code === 0 ? out?.path ?? null : null, exitCode: code };
}

export async function main(argv: string[], deps?: CensusDeps): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  if (argv.includes('--help') || argv.includes('-h')) { for (const l of USAGE) console.log(l); return 0; }
  let opts: CensusOptions;
  try { opts = parseArgs(argv); } catch (e) { log(`[gl-census] ${(e as Error).message}`); for (const l of USAGE) log(l); return EXIT_USAGE; }
  if (!opts.attended) { const bad = idleOverrideProblem(); if (bad) { log(`[gl-census] ${bad}`); return EXIT_USAGE; } }
  const { file, exitCode } = await runCensus(opts, deps ?? defaultDeps(log, argv, opts.attended));
  if (file) {
    if (opts.json) console.log(JSON.stringify(file, null, 2));
    else {
      console.log(`scenario ${file.scenario}${file.params.length ? ` params ${file.params.join(' ')}` : ''}`);
      for (const l of formatCensus(file.result)) console.log(l);
    }
  }
  return exitCode;
}

// Run only as the entry point: tests import parseArgs / runCensus.
if (process.argv[1] && /gl-call-census\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[gl-census] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    if (process.argv.includes('--help') || code === EXIT_PREFLIGHT_ERROR || code === EXIT_PREFLIGHT_SKIP || code === EXIT_USAGE) process.exit(code);
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
