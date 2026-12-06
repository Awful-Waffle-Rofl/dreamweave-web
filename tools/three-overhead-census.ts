/**
 * three-overhead-census - which parts of three.js's per-draw setup a scene pays for, from the counters of a COUNTER BUILD.
 *
 *   AC_ATTACH=http://127.0.0.1:9345 AC_BASE=http://127.0.0.1:3218/ npx tsx tools/three-overhead-census.ts --scenario town-40fps [--frames 120] [--param objbatch=0] [--label L] [--attended] [--out-dir D] [--json]
 *   npx tsx tools/three-overhead-census.ts --help
 *
 * The page must come from a build made with ACJS_THREE_COUNTERS=1 (tools/lib/three-counters.ts injects counters into three.module.js; window.__threeCounters
 * is its ring of the last 120 frames). A normal build has no such object and the probe refuses (exit 3). It attaches the way gl-call-census and perf-ablate
 * do (game-session's enterWorld, AC_ATTACH or --attach), reaches the scenario spot through perf-scenario's gotoScenarioTask, waits for --frames frames of
 * counters, and writes <out-dir>/three-census-<utc>.json (default /home/danie/perf-lab/probes) with the raw frames and the summary, plus a printed table.
 * Counts are context, never cost (docs/perf-lab.md section 1): the hooks add work of their own, so a counter build's frame times mean nothing. Run two
 * sessions that differ in one `--param` (for example `objbatch=0` and the default) to compare what the flag changes.
 *
 * Exit codes (the perf-lab convention): 0 done; 10 preflight skipped; 2 preflight could not decide; 64 bad arguments or unknown scenario;
 * 3 the teleport never landed, a pin did not hold, the page is not a counter build or no frame drew; 1 an unexpected failure; 75 another tool holds the account.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { formatSummary, summarize, type CounterFrame, type CounterSummary } from './lib/three-counters-summary.ts';
import { EXIT_PREFLIGHT_ERROR, EXIT_PREFLIGHT_SKIP, idleOverrideProblem } from './lib/perf-preflight.ts';
import { liveRunner, preflightPorts, preflightPortsFlag } from './perf-ablate.ts';
import { formatRenderer, readRenderer, type RendererRecord } from './lib/perf-renderer.ts';
import { gotoScenarioTask, loadScenario, type PerfPage, type PerfScenario } from './lib/perf-scenario.ts';

export const DEFAULT_OUT_DIR = join(homedir(), 'perf-lab', 'probes');
export const DEFAULT_FRAMES = 120;
/** The runtime's ring size: a recording cannot be longer. */
export const MAX_FRAMES = 120;
export const EXIT_USAGE = 64;
export const EXIT_REFUSED = 3;

export interface CensusOptions { scenario: string; frames: number; outDir: string; json: boolean; attended: boolean; params: string[]; label: string | null }

export const USAGE = [
  'usage: three-overhead-census --scenario <name> [--frames 120] [--param k=v]... [--label L] [--attach [endpoint]] [--attended] [--out-dir D] [--json] | --help',
  '  --scenario   a perf-lab/scenarios name (the spot the census is taken at)',
  `  --frames     frames to record, 1 to ${MAX_FRAMES} (default ${DEFAULT_FRAMES}; the counter ring holds ${MAX_FRAMES})`,
  '  --param      URL parameter passed to the game page (repeatable), for example --param objbatch=0',
  '  --label      a name recorded in the JSON (a queue script finds its finished runs by it)',
  '  --attach     attach to a running Edge (default: AC_ATTACH), like perf-ablate',
  '  --attended   the owner is at the machine: the preflight idle minimum is 0',
  '  --out-dir    where three-census-<utc>.json goes (default ~/perf-lab/probes)',
  '  --json       print the result JSON instead of the table',
  'The page must be a counter build (ACJS_THREE_COUNTERS=1 vite build); any other build refuses with exit 3.',
];

/** Parse argv. Throws a one-line message on bad input. `--param` and `--attach` are also read by game-session (paramArgs / sessionArgs). */
export function parseArgs(argv: string[]): CensusOptions {
  const flags = new Map<string, string | true>();
  const params: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument '${a}'`);
    const key = a.slice(2);
    if (['json', 'attended', 'help'].includes(key)) { flags.set(key, true); continue; }
    if (!['scenario', 'frames', 'out-dir', 'param', 'label', 'attach', 'gpu', 'preflight-ports'].includes(key)) throw new Error(`unknown flag '${a}'`);
    const v = argv[i + 1];
    if (key === 'gpu') continue;
    if (key === 'attach') { if (v !== undefined && !v.startsWith('--')) i++; continue; }
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
    i++;
    if (key === 'param') { params.push(v); continue; }
    if (key === 'preflight-ports') continue;
    flags.set(key, v);
  }
  preflightPortsFlag(argv);
  const scenario = flags.get('scenario');
  if (typeof scenario !== 'string') throw new Error('--scenario <name> is required');
  const raw = flags.get('frames');
  const frames = raw === undefined ? DEFAULT_FRAMES : Number(raw);
  if (!Number.isInteger(frames) || frames < 1 || frames > MAX_FRAMES) throw new Error(`--frames must be an integer from 1 to ${MAX_FRAMES}, got '${String(raw)}'`);
  const label = flags.get('label');
  if (label !== undefined && (typeof label !== 'string' || !/^[A-Za-z0-9._-]{1,80}$/.test(label))) throw new Error(`--label must be 1-80 characters of A-Z a-z 0-9 . _ -, got '${String(label)}'`);
  return { scenario, frames, outDir: typeof flags.get('out-dir') === 'string' ? resolve(flags.get('out-dir') as string) : DEFAULT_OUT_DIR, json: flags.get('json') === true, attended: flags.get('attended') === true, params, label: typeof label === 'string' ? label : null };
}

/** What the page task answers. */
export interface CensusRecording {
  /** The page's /build-id.txt (the counter build's id), or 'unknown'. */
  buildId: string;
  /** frameNo when the recording started and when it ended. */
  start: number;
  end: number;
  frames: CounterFrame[];
}

/**
 * The page expression: waits until `frames` more frames have closed, then answers the last `frames` records. Throws inside the page (the evaluate rejects)
 * when window.__threeCounters is missing, or when no frame closes within the timeout (a hidden or throttled window stops requestAnimationFrame).
 */
export function threeCensusTask(frames: number, opts: { timeoutMs?: number } = {}): string {
  const n = Math.max(1, Math.min(MAX_FRAMES, Math.floor(frames)));
  const timeoutMs = opts.timeoutMs ?? Math.max(15000, n * 250);
  return `(async () => {
  const FRAMES = ${n};
  const TIMEOUT_MS = ${timeoutMs};
  const tc = window.__threeCounters;
  if (!tc || typeof tc.snapshot !== 'function') throw new Error('NOT_A_COUNTER_BUILD: window.__threeCounters is missing');
  const start = tc.frameNo;
  const t0 = performance.now();
  await new Promise((resolve, reject) => {
    const poll = () => {
      if (tc.frameNo >= start + FRAMES) resolve(undefined);
      else if (performance.now() - t0 > TIMEOUT_MS) reject(new Error('three census: only ' + (tc.frameNo - start) + ' of ' + FRAMES + ' frames closed in ' + TIMEOUT_MS + ' ms (hidden or throttled window?)'));
      else setTimeout(poll, 50);
    };
    poll();
  });
  let buildId = 'unknown';
  try { buildId = (await (await fetch(new URL('build-id.txt', location.href).href, { cache: 'no-store' })).text()).trim() || 'unknown'; } catch (e) { /* keep unknown */ }
  return { buildId, start, end: tc.frameNo, frames: tc.snapshot(FRAMES) };
})()`;
}

export interface CensusFile {
  schema: 1;
  kind: 'three-census';
  at: string;
  scenario: string;
  params: string[];
  label: string | null;
  frames: number;
  buildId: string;
  renderer: RendererRecord;
  notes: string[];
  summary: CounterSummary;
  /** The raw frame records the summary was computed from (oldest first). */
  records: CounterFrame[];
}

export const NOTES = [
  'counts are context, never cost (docs/perf-lab.md): the counter hooks add work of their own, so this build\'s frame times mean nothing.',
  'a frame is the span between two requestAnimationFrame callbacks; only frames that drew (renders > 0 and draws > 0) enter the summary.',
  'draws = renderBufferDirect calls: a BatchedMesh is one call however many sub-draws it submits; a transparent double-sided material counts twice (three draws it back then front).',
  'drawsShadow = renderBufferDirect calls three\'s shadow map made (scene === null); drawsTarget = draws while a render target is bound; drawsMain = the rest.',
  'uploaded = uniform-sequence entries whose needsUpdate !== false when WebGLUniforms.upload ran; a struct array (sunLights ...) is one entry. It is not the number of gl.uniform* calls: scalar setters skip an unchanged value, array setters never do.',
  'psetObject = WebGLUniforms.setValue calls for per-object and per-camera uniforms (modelViewMatrix, normalMatrix, modelMatrix, projectionMatrix, viewMatrix, ...) the program has.',
  'why = the first matching reason of three\'s needsProgramChange chain (materialVersion = material.version moved, e.g. needsUpdate = true set by renderObject for a double-sided transparent material).',
];

/** `2026-12-05T10:11:12.345Z` -> `20261205T101112Z`. */
export function utcStamp(d: Date): string { return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'); }

/** The URL the session loads: the perf account's login URL, diag and debug on (window.__ac), the scenario's pins, then the user's --param values. */
export async function censusGameUrl(pins: PerfScenario['pins'], env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv.slice(2)): Promise<string> {
  const { gameUrl, paramArgs, withToolDiagnostics } = await import('./lib/game-session.ts');
  const base = gameUrl({ role: 'perf', cb: 'three-census', params: [], env });
  const params = withToolDiagnostics(base, [['debug', '1'], ['degmul', String(pins.degmul)], ['renderAdapt', String(pins.renderAdapt)], ...paramArgs(argv)]);
  return gameUrl({ role: 'perf', cb: 'three-census', params, env });
}

export interface CensusDeps {
  openSession: (s: PerfScenario) => Promise<{ page: PerfPage; close(): Promise<void> }>;
  closeOwnPages: () => Promise<void>;
  loadScenario: (name: string) => PerfScenario;
  goto: typeof gotoScenarioTask;
  runLive: ReturnType<typeof liveRunner>;
  now: () => Date;
  log: (s: string) => void;
}

async function openLiveSession(s: PerfScenario): Promise<{ page: PerfPage; close(): Promise<void> }> {
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const url = await censusGameUrl(s.pins);
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'three-census', needsStaff: true, timing: true, viewport: { width: 1568, height: 775 }, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  return { page: { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) }, close: async () => { await browser.close().catch(() => undefined); } };
}

export function defaultDeps(log: (s: string) => void, argv: string[], attended: boolean): CensusDeps {
  return {
    openSession: openLiveSession,
    closeOwnPages: async () => { const { closeOwnPages } = await import('./lib/game-session.ts'); await closeOwnPages(); },
    loadScenario: (n) => loadScenario(n), goto: gotoScenarioTask,
    runLive: liveRunner({ ports: preflightPorts(argv), ...(attended ? { idleMinSecs: 0 } : {}) }),
    now: () => new Date(), log,
  };
}

export interface CensusOutcome { file: CensusFile | null; path: string | null; exitCode: number }

export async function runCensus(opts: CensusOptions, deps: CensusDeps): Promise<CensusOutcome> {
  let scenario: PerfScenario;
  try { scenario = deps.loadScenario(opts.scenario); } catch (e) { deps.log(`[three-census] ${(e as Error).message}`); return { file: null, path: null, exitCode: EXIT_USAGE }; }
  let out = null as { file: CensusFile; path: string } | null; // assigned inside the callback below
  const code = await deps.runLive(async () => {
    let session: Awaited<ReturnType<CensusDeps['openSession']>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const went = await deps.goto(session.page, scenario);
      if (!went.arrived || !went.report) { deps.log(`[three-census] ${scenario.name}: the teleport never reached its target cell and position`); return EXIT_REFUSED; }
      for (const c of went.report.checks.filter((x) => !x.ok)) deps.log(`[three-census] pin FAIL ${c.pin}: want ${JSON.stringify(c.want)} got ${JSON.stringify(c.got)}`);
      if (!went.report.held) { deps.log(`[three-census] ${scenario.name}: a pin did not hold`); return EXIT_REFUSED; }
      const renderer = await readRenderer(session.page);
      deps.log(`[three-census] renderer ${formatRenderer(renderer)}; recording ${opts.frames} frames`);
      let rec: CensusRecording;
      try {
        rec = (await session.page.evaluate(threeCensusTask(opts.frames))) as CensusRecording;
      } catch (e) {
        const msg = (e as Error).message ?? String(e);
        if (msg.includes('NOT_A_COUNTER_BUILD')) { deps.log('[three-census] this page is not a counter build (window.__threeCounters is missing): serve a build made with ACJS_THREE_COUNTERS=1'); return EXIT_REFUSED; }
        throw e;
      }
      const summary = summarize(rec.frames);
      if (summary.drawFrames === 0) { deps.log(`[three-census] ${rec.frames.length} frames recorded and none drew (renders > 0 and draws > 0): refusing to write an empty census`); return EXIT_REFUSED; }
      const at = deps.now();
      const file: CensusFile = { schema: 1, kind: 'three-census', at: at.toISOString(), scenario: scenario.name, params: opts.params, label: opts.label, frames: opts.frames, buildId: rec.buildId, renderer, notes: NOTES, summary, records: rec.frames };
      mkdirSync(opts.outDir, { recursive: true });
      const path = join(opts.outDir, `three-census-${utcStamp(at)}.json`);
      writeFileSync(path, JSON.stringify(file, null, 2) + '\n');
      deps.log(`[three-census] wrote ${path}`);
      out = { file, path };
      return 0;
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
  try { opts = parseArgs(argv); } catch (e) { log(`[three-census] ${(e as Error).message}`); for (const l of USAGE) log(l); return EXIT_USAGE; }
  if (!opts.attended) { const bad = idleOverrideProblem(); if (bad) { log(`[three-census] ${bad}`); return EXIT_USAGE; } }
  const { file, exitCode } = await runCensus(opts, deps ?? defaultDeps(log, argv, opts.attended));
  if (file) {
    if (opts.json) console.log(JSON.stringify(file, null, 2));
    else {
      console.log(`scenario ${file.scenario}${file.params.length ? ` params ${file.params.join(' ')}` : ''} build ${file.buildId}`);
      for (const l of formatSummary(file.summary)) console.log(l);
    }
  }
  return exitCode;
}

// Run only as the entry point: tests import parseArgs / runCensus.
if (process.argv[1] && /three-overhead-census\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[three-census] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    if (process.argv.includes('--help') || code === EXIT_PREFLIGHT_ERROR || code === EXIT_PREFLIGHT_SKIP || code === EXIT_USAGE) process.exit(code);
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
