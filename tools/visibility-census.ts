/**
 * visibility-census - per frame, which of the draws a scenario submits reach at least one pixel, by subsystem and pass.
 *
 *   AC_ATTACH=http://127.0.0.1:9351 AC_BASE=http://127.0.0.1:3222/ npx tsx tools/visibility-census.ts --scenario town-40fps [--frames 3] [--param objbatch=0] [--label L] [--attended] [--out-dir D] [--json]
 *   npx tsx tools/visibility-census.ts --help
 *
 * It sizes culling work and is the safety oracle for later culling changes: every draw such a change removes must have had 0 samples. The set a cull may remove is THE REMOVAL SET:
 * objects whose every draw in every pass was zero in every frame (the per-slot `zero in every frame` columns are diagnostics and overcount). Each renderBufferDirect call is wrapped in a gl.ANY_SAMPLES_PASSED query and drawn with its real material, so the stencil
 * test, the alpha test and the sidedness are exactly the frame's own; the answers are polled over the following frames. See
 * tools/lib/visibility-census-lib.ts for what a sample count does and does not say.
 *
 * It attaches the way tools/material-audit.ts does (game-session's enterWorld, AC_ATTACH or --attach; a `debug=1` page exposes window.__ac), reaches the
 * scenario spot through perf-scenario's gotoScenarioTask, and needs no special build. It writes <out-dir>/visibility-census-<utc>.json (default
 * ~/perf-lab/probes) with the raw record and the analysis, and prints a markdown table per pass and subsystem.
 *
 * Counts, never costs: the query wrapper adds work of its own to the frames it records.
 *
 * Exit codes (the perf-lab convention): 0 done; 10 preflight skipped; 2 preflight could not decide; 64 bad arguments or unknown scenario;
 * 3 the teleport never landed, a pin did not hold, the page has no renderer or no WebGL2 queries, no animation frame came within the frame timeout (hidden
 * window), the capture's own bookkeeping failed, or no frame drew; 4 the census is not trustworthy (a built-in control failed, queries never answered, a sample with no draw call, or
 * --fail-on-false-cull with no tagged draw); 5 --fail-on-false-cull and a tagged draw had samples;
 * 1 an unexpected failure; 75 another tool holds the account.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { SUBSYSTEMS } from './lib/material-audit-lib.ts';
import {
  CENSUS_CAPTURE_SRC, SUBSYSTEM_SRC, analyzeCensus, formatCensusSummary,
  type CensusAnalysis, type CensusRecord,
} from './lib/visibility-census-lib.ts';
import { EXIT_PREFLIGHT_ERROR, EXIT_PREFLIGHT_SKIP, idleOverrideProblem } from './lib/perf-preflight.ts';
import { liveRunner, preflightPorts, preflightPortsFlag } from './perf-ablate.ts';
import { formatRenderer, readRenderer, type RendererRecord } from './lib/perf-renderer.ts';
import { gotoScenarioTask, loadScenario, type PerfPage, type PerfScenario } from './lib/perf-scenario.ts';
import { PAGE_RULE_STATE_SRC, classifyFalseCulls, formatExcused, type FalseCullGate, type PageRuleState } from './lib/rule1-residual.ts';

export const DEFAULT_OUT_DIR = join(homedir(), 'perf-lab', 'probes');
/** 8 frames: the far shadow cascade runs only every few frames (SH_FAR_EVERY = 4), so fewer would see each far-cascade draw once and a single frame is not evidence. */
export const DEFAULT_FRAMES = 8;
export const MAX_FRAMES = 20;
export const EXIT_USAGE = 64;
export const EXIT_REFUSED = 3;
/** The census cannot be trusted: a control failed, or some queries never answered. */
export const EXIT_UNTRUSTED = 4;
/** --fail-on-false-cull: a draw tagged userData.dwWouldCull had samples. The file is written. */
export const EXIT_FALSE_CULL = 5;
/** How long the page waits for one animation frame before the capture gives up (a hidden or occluded window stops requestAnimationFrame). */
export const FRAME_TIMEOUT_MS = 5000;
/** How long the page polls for the queries' answers after the last recorded frame. */
export const RESOLVE_TIMEOUT_MS = 5000;

export interface CensusOptions { scenario: string; frames: number; outDir: string; json: boolean; attended: boolean; failOnFalseCull: boolean; params: string[]; label: string | null }

export const USAGE = [
  'usage: visibility-census --scenario <name> [--frames 3] [--param k=v]... [--label L] [--attach [endpoint]] [--attended] [--fail-on-false-cull] [--out-dir D] [--json] | --help',
  '  --scenario   a perf-lab/scenarios name (the spot the census is taken at)',
  `  --frames     frames to record, 1 to ${MAX_FRAMES} (default ${DEFAULT_FRAMES})`,
  '  --param      URL parameter passed to the game page (repeatable), for example --param objbatch=0',
  '  --label      a name recorded in the JSON',
  '  --attach     attach to a running Edge (default: AC_ATTACH), like perf-ablate',
  '  --attended   the owner is at the machine: the preflight idle minimum is 0',
  '  --fail-on-false-cull  exit 5 when a draw tagged userData.dwWouldCull (a cull candidate in dry-run mode) had a sample in a frame it was tagged in; a draw that also carries userData.dwWouldCullCasterKept (a shadow caster the real cull hands to the shadow pass) is excused its shadow-pass samples, never its main-pass ones. In the run where only rule 1 is dry (--param doorclosedry=1, rule 2 and the flood not dry) a main-pass env-cell false cull in the rule 1 allow-list (tools/lib/rule1-residual.ts) is excused too and printed under its own heading; every other run, scenario, subsystem and pass stays strict. The planes stage (on by default in DreamWeave) hides for real unless it is dry too: for its false culls add --param doorwayplanesdry=1 (DreamWeave default-on; upstream also needs --param doorwayplanes=1; both need URL overrides, a production build ignores =1; ?doorwayplanes=0, ?doorwaycull=0 and config "doorwayPlanes": false make it inert). The indoor backdrop clip (on by default in DreamWeave) hides landscape backdrop draws for real too, before this census samples them, and a live clip tags nothing: for its would-cull tags to be judged here add --param backdropclipdry=1 (needs URL overrides; ?backdropclip=0 and config "backdropClip": false make it inert), or use the visibility sweep (--doorway dry makes the clip dry as well)',
  '  --out-dir    where visibility-census-<utc>.json goes (default ~/perf-lab/probes)',
  '  --json       print the result JSON instead of the summary',
  'Any build with debug=1 works (the page exposes window.__ac.sceneManager); no counter build is needed.',
];

/** Parse argv. Throws a one-line message on bad input. `--param` and `--attach` are also read by game-session (paramArgs / sessionArgs). */
export function parseArgs(argv: string[]): CensusOptions {
  const flags = new Map<string, string | true>();
  const params: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument '${a}'`);
    const key = a.slice(2);
    if (['json', 'attended', 'help', 'fail-on-false-cull'].includes(key)) { flags.set(key, true); continue; }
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
  return { scenario, frames, outDir: typeof flags.get('out-dir') === 'string' ? resolve(flags.get('out-dir') as string) : DEFAULT_OUT_DIR, json: flags.get('json') === true, attended: flags.get('attended') === true, failOnFalseCull: flags.get('fail-on-false-cull') === true, params, label: typeof label === 'string' ? label : null };
}

/**
 * The page expression: answers the CensusRecord. Throws inside the page (the evaluate rejects) when window.__ac.sceneManager has no renderer or scene, or when the
 * context has no WebGL2 queries. Passes the library's own source strings through as arguments, so the page evaluates exactly the text the unit tests evaluate.
 */
export function visibilityCensusTask(frames: number, opts: { frameTimeoutMs?: number; resolveMs?: number } = {}): string {
  const n = Math.max(1, Math.min(MAX_FRAMES, Math.floor(frames)));
  const timeoutMs = Math.max(1, Math.floor(opts.frameTimeoutMs ?? FRAME_TIMEOUT_MS));
  const resolveMs = Math.max(1, Math.floor(opts.resolveMs ?? RESOLVE_TIMEOUT_MS));
  return `(async () => {
  const sm = window.__ac && window.__ac.sceneManager;
  if (!sm || !sm.renderer || !sm.scene) throw new Error('NO_RENDERER: window.__ac.sceneManager has no renderer (not a debug=1 page?)');
  const capture = (${CENSUS_CAPTURE_SRC});
  // A hidden window stops requestAnimationFrame, which would leave this evaluate (and the perf lock) hanging with the renderer wrapped: setTimeout still fires, the capture's finally restores the renderer.
  const next = () => new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('NO_FRAME: no animation frame in ${timeoutMs} ms (window hidden or occluded?)')), ${timeoutMs});
    requestAnimationFrame(() => { clearTimeout(t); res(undefined); });
  });
  const rec = await capture(sm.renderer, sm.scene, ${n}, next, ${JSON.stringify(SUBSYSTEM_SRC)}, ${resolveMs});
  let buildId = 'unknown';
  try { buildId = (await (await fetch(new URL('build-id.txt', location.href).href, { cache: 'no-store' })).text()).trim() || 'unknown'; } catch (e) { /* keep unknown */ }
  rec.buildId = buildId;
  // The rules' own report of their state (acDebug getters called with no argument: report-only), read in the same evaluate as the capture: the gate's scope comes from this, not from argv.
  try { rec.ruleState = (${PAGE_RULE_STATE_SRC}); } catch (e) { rec.ruleState = null; }
  return rec;
})()`;
}

export interface CensusFile {
  schema: 1;
  kind: 'visibility-census';
  at: string;
  scenario: string;
  params: string[];
  label: string | null;
  frames: number;
  buildId: string;
  renderer: RendererRecord;
  notes: string[];
  subsystems: Record<string, string>;
  analysis: CensusAnalysis;
  /** The three doorway rules' state the live page reported at capture (null: not reported). The gate's scope is decided from it. */
  ruleState?: PageRuleState | null;
  /** How --fail-on-false-cull split the false culls (tools/lib/rule1-residual.ts); present only when the flag was given. */
  falseCullGate?: FalseCullGate;
  /** The raw capture the analysis was computed from. */
  record: CensusRecord & { buildId?: string; ruleState?: PageRuleState | null };
}

export const NOTES = [
  'counts, never costs: the query wrapper adds work of its own to the frames it records.',
  'a draw is one renderBufferDirect call, drawn with its real material inside a gl.ANY_SAMPLES_PASSED query. Passes: main = the world scene to the canvas or to a render target the size of the drawing buffer (the gfx pipeline scene target), shadow = the shadow-map caster draws (three passes scene null), rt = the world scene into a SMALLER render target (nothing in the repo does this, so it should be empty), other = any scene but the world scene (composite, AO and bloom quads, the AO depth resolve, the water mirror carrier and its proxies, the haze probe). Each render() call is its own pass.',
  'THE REMOVAL SET is the only count to size or validate a cull by: an object belongs to it only when EVERY draw of it, in every pass kind (both sides of a two-pass DoubleSide material, every geometry group, the shadow-map pass, each indoor-view group pass) had no sample in every frame, was seen in at least two frames, and every water-mirror proxy (dwWaMirror.proxy:<name>) that shares its name is clean too. The per-slot "zero in every frame" columns count draw identities one at a time and overcount; they are diagnostics.',
  'ZERO samples means nothing passed the depth and stencil tests for that draw at its place in the frame. A draw WITH samples may still be fully covered by a draw made after it, so sampled counts are an upper bound on what is visible.',
  'zero in every frame = the draw (same object, material, geometry group, pass slot and repeat) had no sample in every recorded frame it was submitted in, every query answered, and (with more than one frame recorded) it was submitted in at least two frames. This is the set a culling change may remove; one frame of zero is not enough, so single-frame draws (a far shadow cascade seen once) are counted apart.',
  'zero + stencil = zero-sample draws whose material writes stencil (stencilWrite, a non-zero write mask, a non-Keep op). A zero-sample draw runs no z-pass op, but its fail and z-fail ops still run on the failing fragments, so these rows need a look before they are culled.',
  'draws that never reach renderBufferDirect (frustum-culled, visible = false) are not in the census; the server-object section lists the scene roots that were not submitted.',
  'built-in controls, all drawn in a main pass in every frame: a mesh clipped off screen must read 0 and a full-screen quad samples (query plumbing); a depth-tested near-plane quad must read samples and a quad behind a depth-writing 4 x 4 pixel occluder must read 0 (depth test); a stencil-Never quad must read 0 (stencil test). The tool exits 4 when any fails. The shadow-map pass (a depth-only framebuffer) has no control of its own: its zeros rest on the same query mechanics.',
  'exit 4 also when a draw had samples although three\'s draw-call counter said no call was made, and with --fail-on-false-cull when no draw carried dwWouldCull (a tag nobody drew would pass vacuously).',
];

/** `2026-12-05T10:11:12.345Z` -> `20261205T101112Z`. */
export function utcStamp(d: Date): string { return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'); }

/** The URL the session loads: the perf account's login URL, diag and debug on (window.__ac), the scenario's pins, then the user's --param values. */
export async function censusGameUrl(pins: PerfScenario['pins'], env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv.slice(2)): Promise<string> {
  const { gameUrl, paramArgs, withToolDiagnostics } = await import('./lib/game-session.ts');
  const base = gameUrl({ role: 'perf', cb: 'visibility-census', params: [], env });
  const params = withToolDiagnostics(base, [['debug', '1'], ['degmul', String(pins.degmul)], ['renderAdapt', String(pins.renderAdapt)], ...paramArgs(argv)]);
  return gameUrl({ role: 'perf', cb: 'visibility-census', params, env });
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
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'visibility-census', needsStaff: true, timing: true, viewport: { width: 1568, height: 775 }, ...sessionArgs() });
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
  try { scenario = deps.loadScenario(opts.scenario); } catch (e) { deps.log(`[visibility-census] ${(e as Error).message}`); return { file: null, path: null, exitCode: EXIT_USAGE }; }
  let out = null as { file: CensusFile; path: string } | null; // assigned inside the callback below
  const code = await deps.runLive(async () => {
    let session: Awaited<ReturnType<CensusDeps['openSession']>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const went = await deps.goto(session.page, scenario);
      if (!went.arrived || !went.report) { deps.log(`[visibility-census] ${scenario.name}: the teleport never reached its target cell and position`); return EXIT_REFUSED; }
      for (const c of went.report.checks.filter((x) => !x.ok)) deps.log(`[visibility-census] pin FAIL ${c.pin}: want ${JSON.stringify(c.want)} got ${JSON.stringify(c.got)}`);
      if (!went.report.held) { deps.log(`[visibility-census] ${scenario.name}: a pin did not hold`); return EXIT_REFUSED; }
      const renderer = await readRenderer(session.page);
      deps.log(`[visibility-census] renderer ${formatRenderer(renderer)}; recording ${opts.frames} frames`);
      let rec: CensusRecord & { buildId?: string; ruleState?: PageRuleState | null };
      try {
        rec = (await session.page.evaluate(visibilityCensusTask(opts.frames))) as CensusRecord & { buildId?: string; ruleState?: PageRuleState | null };
      } catch (e) {
        const msg = (e as Error).message ?? String(e);
        if (msg.includes('NO_RENDERER')) { deps.log('[visibility-census] the page has no window.__ac.sceneManager.renderer: load it with debug=1'); return EXIT_REFUSED; }
        if (msg.includes('NO_QUERIES')) { deps.log(`[visibility-census] ${msg}`); return EXIT_REFUSED; }
        if (msg.includes('NO_CONTROL_CLASSES')) { deps.log(`[visibility-census] ${msg}`); return EXIT_REFUSED; }
        if (msg.includes('NO_FRAME')) { deps.log(`[visibility-census] ${msg}: the page drew no animation frame in time (is the Edge window hidden, minimized or occluded?)`); return EXIT_REFUSED; }
        if (msg.includes('CAPTURE_FAILED')) { deps.log(`[visibility-census] the capture's own bookkeeping failed, the record would be partial: ${msg}`); return EXIT_REFUSED; }
        throw e;
      }
      const analysis = analyzeCensus(rec);
      const worldDraws = analysis.totals.main.draws;
      if (worldDraws === 0) {
        const byKind = new Map<string, number>();
        for (const d of rec.draws) { const k = rec.passes[d[3]]?.kind ?? '?'; byKind.set(k, (byKind.get(k) ?? 0) + 1); }
        deps.log(`[visibility-census] ${opts.frames} frames recorded and no main-pass world draw was seen (${rec.draws.length} draws in all: ${[...byKind].map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}; ${rec.passes.length} passes; resolve ${JSON.stringify(rec.resolve)}): refusing to write an empty census`);
        // Keep the raw record: an empty census usually means the pass classification missed this build's frame structure, which only the record shows.
        try { mkdirSync(opts.outDir, { recursive: true }); const rp = join(opts.outDir, `visibility-census-${utcStamp(deps.now())}-refused.json`); writeFileSync(rp, JSON.stringify({ schema: 1, kind: 'visibility-census-refused', scenario: scenario.name, renderer, record: rec }) + '\n'); deps.log(`[visibility-census] raw record kept at ${rp}`); } catch { /* the refusal stands without it */ }
        return EXIT_REFUSED;
      }
      const at = deps.now();
      const gate = opts.failOnFalseCull ? classifyFalseCulls(analysis.wouldCull.rows, scenario.name, opts.params, rec.ruleState ?? null) : null;
      const file: CensusFile = { schema: 1, kind: 'visibility-census', at: at.toISOString(), scenario: scenario.name, params: opts.params, label: opts.label, frames: opts.frames, buildId: rec.buildId ?? 'unknown', ruleState: rec.ruleState ?? null, renderer, notes: NOTES, subsystems: SUBSYSTEMS, analysis, ...(gate ? { falseCullGate: gate } : {}), record: rec };
      mkdirSync(opts.outDir, { recursive: true });
      const path = join(opts.outDir, `visibility-census-${utcStamp(at)}.json`);
      writeFileSync(path, JSON.stringify(file, null, 2) + '\n');
      deps.log(`[visibility-census] wrote ${path}`);
      out = { file, path };
      if (!analysis.controls.ok) { for (const p of analysis.controls.problems) deps.log(`[visibility-census] CONTROL FAILED: ${p}`); return EXIT_UNTRUSTED; }
      if (analysis.sampledNoCall > 0) { deps.log(`[visibility-census] ${analysis.sampledNoCall} draws had samples while three's draw-call counter said no call was made: the counter is lying, the census is not trustworthy`); return EXIT_UNTRUSTED; }
      if (analysis.unresolved > 0 || analysis.notQueried > 0) { deps.log(`[visibility-census] ${analysis.unresolved} queries never answered and ${analysis.notQueried} draws had no query: the census is not trustworthy`); return EXIT_UNTRUSTED; }
      if (opts.failOnFalseCull && analysis.wouldCull.taggedDistinct === 0) { deps.log('[visibility-census] --fail-on-false-cull was set and no draw carried dwWouldCull (a tag set on an object that is not drawn, a misspelled key, or one set after the render): the gate would pass on nothing'); return EXIT_UNTRUSTED; }
      if (gate) {
        deps.log(`[visibility-census] dry-run gate: ${analysis.wouldCull.taggedDistinct} distinct tagged draws, ${analysis.wouldCull.falseCulls} false culls${gate.excused.length > 0 ? ` (${gate.excused.length} excused by the rule 1 allow-list, ${gate.failing.length} failing)` : ''}`);
        // The excused rows are printed here and only here (the night script merges stderr and stdout, so a second print in main would repeat the heading); they are also in the file's falseCullGate.
        for (const l of formatExcused(gate)) deps.log(l);
        if (gate.scope === 'strict' && gate.failing.length > 0 && analysis.wouldCull.falseCulls > 0) deps.log(`[visibility-census] rule 1 allow-list not applied: ${gate.strictBecause}`);
        if (gate.failing.length > 0) { deps.log(`[visibility-census] ${gate.failing.length} FALSE CULLS: draws tagged dwWouldCull had samples (${gate.failing.filter((r) => r.pass === 'main').length} in a main pass)`); return EXIT_FALSE_CULL; }
      }
      return 0;
    } finally {
      try { await session?.close(); } finally { await deps.closeOwnPages(); }
    }
  });
  // A file exists for exit 0, 4 and 5 (written so the failure can be inspected); a skip (10), an error (2) or a refusal (3) never writes one.
  const wrote = code === 0 || code === EXIT_UNTRUSTED || code === EXIT_FALSE_CULL;
  return { file: wrote ? out?.file ?? null : null, path: wrote ? out?.path ?? null : null, exitCode: code };
}

export async function main(argv: string[], deps?: CensusDeps): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  if (argv.includes('--help') || argv.includes('-h')) { for (const l of USAGE) console.log(l); return 0; }
  let opts: CensusOptions;
  try { opts = parseArgs(argv); } catch (e) { log(`[visibility-census] ${(e as Error).message}`); for (const l of USAGE) log(l); return EXIT_USAGE; }
  if (!opts.attended) { const bad = idleOverrideProblem(); if (bad) { log(`[visibility-census] ${bad}`); return EXIT_USAGE; } }
  const { file, exitCode } = await runCensus(opts, deps ?? defaultDeps(log, argv, opts.attended));
  if (file) {
    if (opts.json) console.log(JSON.stringify(file, null, 2));
    else {
      console.log(`scenario ${file.scenario}${file.params.length ? ` params ${file.params.join(' ')}` : ''} build ${file.buildId}`);
      for (const l of formatCensusSummary(file.analysis)) console.log(l);
    }
  }
  return exitCode;
}

// Run only as the entry point: tests import parseArgs / runCensus.
if (process.argv[1] && /visibility-census\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[visibility-census] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    if (process.argv.includes('--help') || code === EXIT_PREFLIGHT_ERROR || code === EXIT_PREFLIGHT_SKIP || code === EXIT_USAGE) process.exit(code);
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
