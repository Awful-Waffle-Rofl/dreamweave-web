/**
 * material-audit - how many of the materials a scenario's frame draws are duplicates that could be one material, and who makes them.
 *
 *   AC_ATTACH=http://127.0.0.1:9350 AC_BASE=http://127.0.0.1:3221/ npx tsx tools/material-audit.ts --scenario town-40fps [--frames 3] [--param objbatch=0] [--label L] [--attended] [--out-dir D] [--json]
 *   npx tsx tools/material-audit.ts --help
 *
 * It needs NO special build: it attaches the way the census probe on branch perf/three-overhead-census does (game-session's enterWorld, AC_ATTACH or --attach; a `debug=1`
 * page exposes window.__ac), reaches the scenario spot through perf-scenario's gotoScenarioTask, then wraps WebGLRenderer.renderBufferDirect for --frames
 * frames (tools/lib/material-audit-lib.ts AUDIT_CAPTURE_SRC), records every draw, and computes each rendered material's share key after the last frame
 * (SHARE_KEY_SRC). The analysis (distinct keys, duplicate groups, modelled refreshes) is pure Node code in the same library. It writes
 * <out-dir>/material-audit-<utc>.json (default /home/danie/perf-lab/probes) with the raw record and the analysis, and prints a summary.
 *
 * Counts, never costs: the wrapper adds work of its own to the frames it records. The refresh numbers after sharing are a MODEL (see countRefreshes),
 * not a measurement: build the shared-material change and run the census counters to measure it.
 *
 * Exit codes (the perf-lab convention): 0 done; 10 preflight skipped; 2 preflight could not decide; 64 bad arguments or unknown scenario;
 * 3 the teleport never landed, a pin did not hold, the page has no renderer, no animation frame came within the frame timeout (hidden window), the capture's own bookkeeping failed, or no frame drew; 1 an unexpected failure; 75 another tool holds the account.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AUDIT_CAPTURE_SRC, SHARE_KEY_SRC, SUBSYSTEMS, SUBSYSTEM_SRC, analyzeAudit, formatAuditSummary,
  type AuditAnalysis, type AuditRecord,
} from './lib/material-audit-lib.ts';
import { EXIT_PREFLIGHT_ERROR, EXIT_PREFLIGHT_SKIP, idleOverrideProblem } from './lib/perf-preflight.ts';
import { liveRunner, preflightPorts, preflightPortsFlag } from './perf-ablate.ts';
import { formatRenderer, readRenderer, type RendererRecord } from './lib/perf-renderer.ts';
import { gotoScenarioTask, loadScenario, type PerfPage, type PerfScenario } from './lib/perf-scenario.ts';

export const DEFAULT_OUT_DIR = join(homedir(), 'perf-lab', 'probes');
export const DEFAULT_FRAMES = 3;
export const MAX_FRAMES = 20;
export const EXIT_USAGE = 64;
export const EXIT_REFUSED = 3;
/** How long the page waits for one animation frame before the capture gives up (a hidden or occluded window stops requestAnimationFrame). */
export const FRAME_TIMEOUT_MS = 5000;

export interface AuditOptions { scenario: string; frames: number; outDir: string; json: boolean; attended: boolean; params: string[]; label: string | null }

export const USAGE = [
  'usage: material-audit --scenario <name> [--frames 3] [--param k=v]... [--label L] [--attach [endpoint]] [--attended] [--out-dir D] [--json] | --help',
  '  --scenario   a perf-lab/scenarios name (the spot the audit is taken at)',
  `  --frames     frames to record, 1 to ${MAX_FRAMES} (default ${DEFAULT_FRAMES}); the group tables come from the last one`,
  '  --param      URL parameter passed to the game page (repeatable), for example --param objbatch=0',
  '  --label      a name recorded in the JSON',
  '  --attach     attach to a running Edge (default: AC_ATTACH), like perf-ablate',
  '  --attended   the owner is at the machine: the preflight idle minimum is 0',
  '  --out-dir    where material-audit-<utc>.json goes (default ~/perf-lab/probes)',
  '  --json       print the result JSON instead of the summary',
  'Any build with debug=1 works (the page exposes window.__ac.sceneManager); no counter build is needed.',
];

/** Parse argv. Throws a one-line message on bad input. `--param` and `--attach` are also read by game-session (paramArgs / sessionArgs). */
export function parseArgs(argv: string[]): AuditOptions {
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

/**
 * The page expression: answers the AuditRecord. Throws inside the page (the evaluate rejects) when window.__ac.sceneManager has no renderer or scene.
 * Passes the library's own source strings through as arguments, so the page evaluates exactly the text the unit tests evaluate.
 */
export function materialAuditTask(frames: number, opts: { frameTimeoutMs?: number } = {}): string {
  const n = Math.max(1, Math.min(MAX_FRAMES, Math.floor(frames)));
  const timeoutMs = Math.max(1, Math.floor(opts.frameTimeoutMs ?? FRAME_TIMEOUT_MS));
  return `(async () => {
  const sm = window.__ac && window.__ac.sceneManager;
  if (!sm || !sm.renderer || !sm.scene) throw new Error('NO_RENDERER: window.__ac.sceneManager has no renderer (not a debug=1 page?)');
  const capture = (${AUDIT_CAPTURE_SRC});
  // A hidden window stops requestAnimationFrame, which would leave this evaluate (and the perf lock) hanging with the renderer wrapped: setTimeout still fires, the capture's finally restores the renderer.
  const next = () => new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('NO_FRAME: no animation frame in ${timeoutMs} ms (window hidden or occluded?)')), ${timeoutMs});
    requestAnimationFrame(() => { clearTimeout(t); res(undefined); });
  });
  const rec = await capture(sm.renderer, sm.scene, ${n}, next, ${JSON.stringify(SHARE_KEY_SRC)}, ${JSON.stringify(SUBSYSTEM_SRC)});
  let buildId = 'unknown';
  try { buildId = (await (await fetch(new URL('build-id.txt', location.href).href, { cache: 'no-store' })).text()).trim() || 'unknown'; } catch (e) { /* keep unknown */ }
  rec.buildId = buildId;
  return rec;
})()`;
}

export interface AuditFile {
  schema: 1;
  kind: 'material-audit';
  at: string;
  scenario: string;
  params: string[];
  label: string | null;
  frames: number;
  buildId: string;
  renderer: RendererRecord;
  notes: string[];
  subsystems: Record<string, string>;
  analysis: AuditAnalysis;
  /** The raw capture the analysis was computed from. */
  record: AuditRecord & { buildId?: string };
}

export const NOTES = [
  'counts, never costs: the renderBufferDirect wrapper adds work of its own to the frames it records.',
  'a world draw is a renderBufferDirect call whose scene is the world scene; shadow-pass and other-scene draws are counted apart (otherDraws) and left out of every table. Each render() call is its own pass (three resets its current material id at the end of every render()).',
  'duplicate = equal at the snapshot, not mergeable. Per-object copies (server objects, the player, wielded items, particle systems) are made on purpose (MaterialOwnership.ts) so a fade, flash or tween does not bleed onto another object; they are counted as "owned", never as safely mergeable. A cacheable group is also flagged, and not counted safe, when its members\' recorded programs differ or their draws carry different geometry or object program inputs (normal, tangent, vertex alpha, uv sets, instance colour, morph, object kind).',
  'the state key (textures ignored) is a LOWER BOUND that sharing materials cannot reach: three binds textures inside the uniform refresh, so skipping the refresh for a sampler-only difference needs a split refresh/bind path (a three.js patch) or texture arrays / an atlas.',
  'a transparent DoubleSide material without forceSinglePass is drawn in two passes with a program switch each; every such row counts as a refresh in refreshNow and every refreshAfter, and sharing cannot help it.',
  'share key = every own field of the material, customProgramCacheKey(), onBeforeCompile presence, every texture slot, and the uniform values three holds for it (renderer.properties), minus id/uuid/name/userData/version and the scene-wide light and fog uniforms.',
  'strict compares Texture objects, share compares Texture Sources plus sampler and transform state, loose compares Sources only (an upper bound). Per-texture state the game keeps outside the Texture (TextureSamplerPrefs registry) is invisible to every key.',
  'refreshNow counts draws whose material.id (or object kind, a program switch) differs from the previous draw in the same pass, the trigger at three.module.js:18609 (r186.1). refreshAfter re-sorts the opaque list by painterSortStable (groupOrder, renderOrder, material.id, materialVariant) with equal-key materials as one id; transparent lists keep their z order, as reversePainterSortStable never sorts by material. It is a model: refreshNowModel (same re-sort with the real ids) must equal refreshNow, or the model is wrong.',
];

/** `2026-12-05T10:11:12.345Z` -> `20261205T101112Z`. */
export function utcStamp(d: Date): string { return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'); }

/** The URL the session loads: the perf account's login URL, diag and debug on (window.__ac), the scenario's pins, then the user's --param values. */
export async function auditGameUrl(pins: PerfScenario['pins'], env: NodeJS.ProcessEnv = process.env, argv: string[] = process.argv.slice(2)): Promise<string> {
  const { gameUrl, paramArgs, withToolDiagnostics } = await import('./lib/game-session.ts');
  const base = gameUrl({ role: 'perf', cb: 'material-audit', params: [], env });
  const params = withToolDiagnostics(base, [['debug', '1'], ['degmul', String(pins.degmul)], ['renderAdapt', String(pins.renderAdapt)], ...paramArgs(argv)]);
  return gameUrl({ role: 'perf', cb: 'material-audit', params, env });
}

export interface AuditDeps {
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
  const url = await auditGameUrl(s.pins);
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'material-audit', needsStaff: true, timing: true, viewport: { width: 1568, height: 775 }, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  return { page: { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) }, close: async () => { await browser.close().catch(() => undefined); } };
}

export function defaultDeps(log: (s: string) => void, argv: string[], attended: boolean): AuditDeps {
  return {
    openSession: openLiveSession,
    closeOwnPages: async () => { const { closeOwnPages } = await import('./lib/game-session.ts'); await closeOwnPages(); },
    loadScenario: (n) => loadScenario(n), goto: gotoScenarioTask,
    runLive: liveRunner({ ports: preflightPorts(argv), ...(attended ? { idleMinSecs: 0 } : {}) }),
    now: () => new Date(), log,
  };
}

export interface AuditOutcome { file: AuditFile | null; path: string | null; exitCode: number }

export async function runAudit(opts: AuditOptions, deps: AuditDeps): Promise<AuditOutcome> {
  let scenario: PerfScenario;
  try { scenario = deps.loadScenario(opts.scenario); } catch (e) { deps.log(`[material-audit] ${(e as Error).message}`); return { file: null, path: null, exitCode: EXIT_USAGE }; }
  let out = null as { file: AuditFile; path: string } | null; // assigned inside the callback below
  const code = await deps.runLive(async () => {
    let session: Awaited<ReturnType<AuditDeps['openSession']>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const went = await deps.goto(session.page, scenario);
      if (!went.arrived || !went.report) { deps.log(`[material-audit] ${scenario.name}: the teleport never reached its target cell and position`); return EXIT_REFUSED; }
      for (const c of went.report.checks.filter((x) => !x.ok)) deps.log(`[material-audit] pin FAIL ${c.pin}: want ${JSON.stringify(c.want)} got ${JSON.stringify(c.got)}`);
      if (!went.report.held) { deps.log(`[material-audit] ${scenario.name}: a pin did not hold`); return EXIT_REFUSED; }
      const renderer = await readRenderer(session.page);
      deps.log(`[material-audit] renderer ${formatRenderer(renderer)}; recording ${opts.frames} frames`);
      let rec: AuditRecord & { buildId?: string };
      try {
        rec = (await session.page.evaluate(materialAuditTask(opts.frames))) as AuditRecord & { buildId?: string };
      } catch (e) {
        const msg = (e as Error).message ?? String(e);
        if (msg.includes('NO_RENDERER')) { deps.log('[material-audit] the page has no window.__ac.sceneManager.renderer: load it with debug=1'); return EXIT_REFUSED; }
        if (msg.includes('NO_FRAME')) { deps.log(`[material-audit] ${msg}: the page drew no animation frame in time (is the Edge window hidden, minimized or occluded?)`); return EXIT_REFUSED; }
        if (msg.includes('CAPTURE_FAILED')) { deps.log(`[material-audit] the capture's own bookkeeping failed, the record would be partial: ${msg}`); return EXIT_REFUSED; }
        throw e;
      }
      const analysis = analyzeAudit(rec);
      if (analysis.mean.worldDraws === 0) { deps.log(`[material-audit] ${opts.frames} frames recorded and no world draw was seen: refusing to write an empty audit`); return EXIT_REFUSED; }
      const at = deps.now();
      const file: AuditFile = { schema: 1, kind: 'material-audit', at: at.toISOString(), scenario: scenario.name, params: opts.params, label: opts.label, frames: opts.frames, buildId: rec.buildId ?? 'unknown', renderer, notes: NOTES, subsystems: SUBSYSTEMS, analysis, record: rec };
      mkdirSync(opts.outDir, { recursive: true });
      const path = join(opts.outDir, `material-audit-${utcStamp(at)}.json`);
      writeFileSync(path, JSON.stringify(file, null, 2) + '\n');
      deps.log(`[material-audit] wrote ${path}`);
      out = { file, path };
      return 0;
    } finally {
      try { await session?.close(); } finally { await deps.closeOwnPages(); }
    }
  });
  // Only a body that returned 0 (the file was written) yields a file; a skip (10), an error (2) or a refusal (3) never does.
  return { file: code === 0 ? out?.file ?? null : null, path: code === 0 ? out?.path ?? null : null, exitCode: code };
}

export async function main(argv: string[], deps?: AuditDeps): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  if (argv.includes('--help') || argv.includes('-h')) { for (const l of USAGE) console.log(l); return 0; }
  let opts: AuditOptions;
  try { opts = parseArgs(argv); } catch (e) { log(`[material-audit] ${(e as Error).message}`); for (const l of USAGE) log(l); return EXIT_USAGE; }
  if (!opts.attended) { const bad = idleOverrideProblem(); if (bad) { log(`[material-audit] ${bad}`); return EXIT_USAGE; } }
  const { file, exitCode } = await runAudit(opts, deps ?? defaultDeps(log, argv, opts.attended));
  if (file) {
    if (opts.json) console.log(JSON.stringify(file, null, 2));
    else {
      console.log(`scenario ${file.scenario}${file.params.length ? ` params ${file.params.join(' ')}` : ''} build ${file.buildId}`);
      for (const l of formatAuditSummary(file.analysis)) console.log(l);
    }
  }
  return exitCode;
}

// Run only as the entry point: tests import parseArgs / runAudit.
if (process.argv[1] && /material-audit\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[material-audit] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    if (process.argv.includes('--help') || code === EXIT_PREFLIGHT_ERROR || code === EXIT_PREFLIGHT_SKIP || code === EXIT_USAGE) process.exit(code);
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
