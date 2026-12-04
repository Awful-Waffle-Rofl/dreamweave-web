/**
 * perf-ablate - cost attribution by object kind (plan: docs/superpowers/specs/2026-12-03-perf-lab-plan.md section 3 and PR4).
 *
 *   npx tsx tools/perf-ablate.ts --scenario <name> --ablate a,b [--slices 12] [--slice-ms 4000] [--settle-ms 400]
 *                                [--label L] [--runs-dir D] [--seed N] [--json]
 *   npx tsx tools/perf-ablate.ts --list         the catalog (no browser)
 *
 * One login, `gotoScenarioTask` (the scenario's pins), then ONE standing-still session of interleaved slices: base, ablation, base, ablation ...
 * (tools/lib/perf-ablate-lib.ts). Ablation is the only evidence that attributes a shared code path (matrix walk, draw submission) to an object kind;
 * the counts it prints under `context` are never cost. Each ablation row carries the primary metric (per-frame WORK time, the frameStep total), every
 * phase and the render split, each as `deltaMs` (ablated minus base: negative means the ablated work cost that much) with a bootstrap CI over slices
 * and the within-session base/base noise floor, all from tools/lib/perf-stats.ts. A row whose control did not observe the effect, or whose revert did
 * not restore the scene, is REFUSED: it carries the evidence and no deltas.
 *
 * Writes <runs-dir>/<label>/ablate.json (default runs dir /home/danie/perf-lab/runs).
 *
 * Exit codes (the perf-lab convention, PR5's perf-preflight): 0 every requested row has a verdict; 10 the preflight skipped (a reason, e.g. the owner is
 * active); 2 the preflight could not decide (a check errored); 64 (EX_USAGE) bad arguments or an unknown scenario; 3 the teleport never landed, a pin did not
 * hold, or a row was refused; 1 an unexpected failure (records.partial.json holds what was recorded); 75 another tool holds the account (game-session).
 *
 * LIVE WIRING (plan section 5): this PR does not wire the live-stack lock or the preflight. Until PR5's `withLiveLock` / preflight land, a live run
 * needs, from the caller: `flock /tmp/dw-live-stack.lock`, AC_ACCOUNT_WAIT=600, a muted attached Edge (--mute-audio), AC_DW_FILES_DIR_BROWSER in Windows
 * spelling, and an injected preflight (PerfAblateDeps.preflight). The default refuses.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ABLATIONS, ABLATION_NAMES, ablationByName, type Ablation } from './lib/ablations.ts';
import {
  ABLATE_SCHEMA, PRIMARY_METRIC, ScheduleError, analyze, assertFloorSupport, buildSchedule, runSchedule,
  type AblateAnalysis, type AblationRow,
} from './lib/perf-ablate-lib.ts';
import { MIN_SESSIONS_PER_ARM } from './lib/perf-stats.ts';
import { gotoScenarioTask, loadScenario, readPinsTask, type GotoResult, type PerfPage, type PerfScenario, type PinReport } from './lib/perf-scenario.ts';

export const DEFAULT_RUNS_DIR = join(homedir(), 'perf-lab', 'runs');
export const DEFAULT_SLICES = 12;
export const DEFAULT_SLICE_MS = 4000;
export const DEFAULT_SETTLE_MS = 400;
export const DEFAULT_SEED = 20261204;
export const MIN_SLICE_MS = 500;

export interface AblateOptions {
  scenario: string;
  ablate: string[];
  slices: number;
  sliceMs: number;
  settleMs: number;
  seed: number;
  label: string;
  runsDir: string;
  json: boolean;
}

// TODO(PR5): import these from ./lib/perf-preflight.ts once PR5 (perf-lab/preflight) merges and delete the local copies. They mirror
// tools/lib/perf-preflight.ts on origin/perf-lab/preflight: EXIT_PREFLIGHT_SKIP, PreflightFacts and PreflightResult.
export const EXIT_PREFLIGHT_SKIP = 10;
export const EXIT_PREFLIGHT_ERROR = 2;
export const EXIT_USAGE = 64;
export const EXIT_REFUSED = 3;

export interface PreflightFacts {
  bridgeSessions: number | 'down' | null;
  otherSessions: number | null;
  idleSecs: number | null;
  acclientProcesses: number | null;
  busyPorts: number[] | null;
  /** This PowerShell's session id and the interactive (explorer.exe) one; idle time is only trusted when they match. */
  psSession: number | null;
  interactiveSession: number | null;
  windowsCpuPct: number | null;
}
export interface PreflightResult { ok: boolean; reasons: string[]; errors: string[]; facts: PreflightFacts }
export type Preflight = () => Promise<PreflightResult>;

export interface LiveSession { page: PerfPage; close(): Promise<void> }

export interface PerfAblateDeps {
  /** Decides whether a live run may start. The default refuses (PR5's preflight is required). */
  preflight: Preflight;
  /** Logs in and returns the page (default: game-session's enterWorld, the way perf-scenario goto does). */
  openSession: (s: PerfScenario) => Promise<LiveSession>;
  /** Loads a scenario by name (default: perf-lab/scenarios). */
  loadScenario: (name: string) => PerfScenario;
  /** Puts the session into the scenario and applies its pins (default: perf-scenario's gotoScenarioTask, the one pin implementation). */
  goto: (page: PerfPage, s: PerfScenario) => Promise<GotoResult>;
  /** A pure read of the pins (default: readPinsTask). */
  readPins: (page: PerfPage, s: PerfScenario) => Promise<PinReport>;
  now: () => Date;
  log: (s: string) => void;
}

const NO_FACTS: PreflightFacts = { bridgeSessions: null, otherSessions: null, idleSecs: null, acclientProcesses: null, busyPorts: null, psSession: null, interactiveSession: null, windowsCpuPct: null };

/** The default: a skip. A live run needs the real preflight injected (perf-preflight's `preflight`, PR5). */
export const REFUSING_PREFLIGHT: Preflight = async () => ({
  ok: false,
  reasons: ['no preflight is wired: perf-ablate refuses to run live until the perf-lab preflight (PR5, tools/lib/perf-preflight.ts: bridge sessions, Windows idle time, acclient.exe, ports, the live-stack lock) is injected'],
  errors: [],
  facts: NO_FACTS,
});

/** Parse argv. Throws a one-line message on bad input (exit 2). */
export function parseArgs(argv: string[], now: () => Date = () => new Date()): AblateOptions {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument '${a}'`);
    const key = a.slice(2);
    if (['json', 'list'].includes(key)) { flags.set(key, true); continue; }
    if (!['scenario', 'ablate', 'slices', 'slice-ms', 'settle-ms', 'seed', 'label', 'runs-dir', 'param', 'gpu', 'attach'].includes(key)) throw new Error(`unknown flag '${a}'`);
    const v = argv[i + 1];
    if (key === 'gpu') { continue; }
    if (key === 'attach') { if (v !== undefined && !v.startsWith('--')) i++; continue; }
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
    i++;
    if (key === 'param') continue; // read by game-session's paramArgs
    flags.set(key, v);
  }
  const int = (k: string, dflt: number, min: number): number => {
    const raw = flags.get(k);
    if (raw === undefined) return dflt;
    const n = Number(raw);
    if (typeof raw !== 'string' || !Number.isInteger(n) || n < min) throw new Error(`--${k} must be an integer >= ${min}, got '${String(raw)}'`);
    return n;
  };
  const scenario = flags.get('scenario');
  if (typeof scenario !== 'string') throw new Error('--scenario <name> is required');
  const ablateRaw = flags.get('ablate');
  if (typeof ablateRaw !== 'string') throw new Error(`--ablate a,b is required (catalog: ${ABLATION_NAMES.join(', ')})`);
  const ablate = ablateRaw.split(',').map((s) => s.trim()).filter(Boolean);
  if (ablate.length === 0) throw new Error('--ablate named no ablation');
  if (new Set(ablate).size !== ablate.length) throw new Error('--ablate names an ablation twice');
  for (const n of ablate) ablationByName(n); // throws for an unknown name
  const slices = int('slices', DEFAULT_SLICES, MIN_SESSIONS_PER_ARM);
  assertFloorSupport(slices, ablate.length);
  const label = typeof flags.get('label') === 'string' ? (flags.get('label') as string) : `ablate-${scenario}-${now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(label)) throw new Error(`--label must be letters, digits, . _ - only, got '${label}'`);
  return {
    scenario, ablate, slices,
    sliceMs: int('slice-ms', DEFAULT_SLICE_MS, MIN_SLICE_MS),
    settleMs: int('settle-ms', DEFAULT_SETTLE_MS, 0),
    seed: int('seed', DEFAULT_SEED, 0),
    label,
    runsDir: typeof flags.get('runs-dir') === 'string' ? resolve(flags.get('runs-dir') as string) : DEFAULT_RUNS_DIR,
    json: flags.get('json') === true,
  };
}

export interface AblateResult {
  schema: typeof ABLATE_SCHEMA;
  kind: 'ablate';
  label: string;
  scenario: string;
  at: string;
  options: { ablate: string[]; slices: number; sliceMs: number; settleMs: number; seed: number };
  /** What the numbers mean. */
  notes: string[];
  primaryMetric: string;
  /** What the preflight saw (idle time, bridge sessions, Windows CPU load ...): the session record. */
  preflight: PreflightResult;
  pins: PinReport;
  pinsHeldAtEnd: boolean;
  noiseFloors: AblateAnalysis['noiseFloors'];
  baseSlices: number;
  ablations: Record<string, AblationRow & { describe: string }>;
}

const NOTES = [
  'deltaMs is ablated minus base in ms per frame of the primary metric (work = the frame phases summed): NEGATIVE means the ablated work cost that much.',
  'verdict is perf-stats with the ablated arm as the candidate: improved = ablated frames faster than base by more than the floor and a CI excluding 0 (the kind costs measurable time); neutral = not distinguishable from the within-session noise floor, NOT zero cost.',
  'the CI and the floor cover slice-to-slice variation inside this ONE session only; they say nothing about session-to-session variation. Use perf-ab for any cross-session claim.',
  'context holds counts (draw calls, triangles, apply info): never cost.',
  'a refused row failed its control (the effect was not observed, or the base quantity was already 0), did not restore what it touched, or had a stub replaced by the game mid-slice; it has no deltas.',
  'kinds whose roots are top-level scene children (pooled scenery, statics and buildings, server objects, terrain pools, the retail sky) shed their matrix walk AND their draw submission; particles and the Veil are nested and shed only the submission.',
  'objects.anim stubs ALL of ServerObjectManager.updateAnimations: creature sequences, the local player\'s animation, remote physics, projectiles and default animations. objects.anim.remote keeps the local player\'s.',
  'known limitation: a pooled root that was visible at apply and that the game hides mid-slice is shown again by revert (indistinguishable from the ablation\'s own hide); objects.hidden is protected because its revert has the game re-derive visibility.',
  'sceneDiff is every scene node that differed between before-apply and after-revert (informational: a live scene changes by itself); restore is the check that refuses.',
];

export interface RunOutcome { result: AblateResult | null; exitCode: number }

/** The whole run against injected deps (the CLI wraps this; the tests call it with a fake page). */
export async function runAblate(opts: AblateOptions, deps: PerfAblateDeps): Promise<RunOutcome> {
  let scenario: PerfScenario;
  try { scenario = deps.loadScenario(opts.scenario); } catch (e) { deps.log(`[perf-ablate] ${(e as Error).message}`); return { result: null, exitCode: EXIT_USAGE }; }
  const pre = await deps.preflight();
  if (!pre.ok) {
    for (const r of pre.reasons) deps.log(`[perf-ablate] preflight skip: ${r}`);
    for (const r of pre.errors) deps.log(`[perf-ablate] preflight error: ${r}`);
    return { result: null, exitCode: pre.reasons.length ? EXIT_PREFLIGHT_SKIP : EXIT_PREFLIGHT_ERROR };
  }
  const ablations: Ablation[] = opts.ablate.map(ablationByName);
  const dir = join(opts.runsDir, opts.label);
  const session = await deps.openSession(scenario);
  try {
    const { arrived, report } = await deps.goto(session.page, scenario);
    if (!arrived || !report) { deps.log(`[perf-ablate] ${scenario.name}: the teleport never reached its target cell and position`); return { result: null, exitCode: EXIT_REFUSED }; }
    for (const c of report.checks.filter((x) => !x.ok)) deps.log(`[perf-ablate] pin FAIL ${c.pin}: want ${JSON.stringify(c.want)} got ${JSON.stringify(c.got)}`);
    if (!report.held) { deps.log(`[perf-ablate] ${scenario.name}: a pin did not hold`); return { result: null, exitCode: EXIT_REFUSED }; }
    const schedule = buildSchedule(opts.ablate, opts.slices);
    deps.log(`[perf-ablate] ${schedule.length} slices of ${opts.sliceMs} ms (about ${Math.round((schedule.length * (opts.sliceMs + opts.settleMs)) / 1000)} s), ablations ${opts.ablate.join(', ')}`);
    let records;
    try {
      records = await runSchedule(session.page, schedule, ablations, { sliceMs: opts.sliceMs, settleMs: opts.settleMs, tolerantFingerprint: true }, deps.log);
    } catch (e) {
      if (e instanceof ScheduleError) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'records.partial.json'), JSON.stringify(e.records) + '\n');
        deps.log(`[perf-ablate] ${e.message}; the active ablation was reverted, ${e.records.length} slices saved to ${join(dir, 'records.partial.json')}`);
        return { result: null, exitCode: 1 };
      }
      throw e;
    }
    // The raw slices first: an analysis failure must not lose a 10-minute session.
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'records.json'), JSON.stringify(records) + '\n');
    const endPins = await deps.readPins(session.page, scenario);
    const analysis = analyze(records, ablations, { cycles: opts.slices, seed: opts.seed });
    const rows: AblateResult['ablations'] = {};
    for (const a of ablations) rows[a.name] = { ...analysis.ablations[a.name], describe: a.describe };
    const result: AblateResult = {
      schema: ABLATE_SCHEMA, kind: 'ablate', label: opts.label, scenario: scenario.name, at: deps.now().toISOString(),
      options: { ablate: opts.ablate, slices: opts.slices, sliceMs: opts.sliceMs, settleMs: opts.settleMs, seed: opts.seed },
      notes: NOTES, primaryMetric: PRIMARY_METRIC, preflight: pre, pins: report, pinsHeldAtEnd: endPins.held,
      noiseFloors: analysis.noiseFloors, baseSlices: analysis.baseSlices, ablations: rows,
    };
    writeFileSync(join(dir, 'ablate.json'), JSON.stringify(result, null, 2) + '\n');
    deps.log(`[perf-ablate] wrote ${join(dir, 'ablate.json')} (raw slices in records.json)`);
    const refused = Object.values(rows).some((r) => r.refused);
    const drift = !endPins.held;
    if (drift) deps.log('[perf-ablate] a pin no longer held at the end of the run: the numbers are not trustworthy');
    return { result, exitCode: refused || drift ? EXIT_REFUSED : 0 };
  } finally {
    await session.close();
  }
}

/** One line per ablation (and the work-time floor), for the terminal. */
export function formatSummary(r: AblateResult): string[] {
  const f = r.noiseFloors[PRIMARY_METRIC];
  const lines = [`perf-ablate ${r.scenario} (${r.label}): ${r.options.slices} slices per arm, primary metric ${r.primaryMetric}, within-session floor ${f ? f.value.toFixed(3) : '?'} ms`];
  for (const [name, row] of Object.entries(r.ablations)) {
    if (row.refused || !row.work) { lines.push(`  ${name.padEnd(18)} REFUSED: ${row.reason}`); continue; }
    const w = row.work;
    lines.push(`  ${name.padEnd(18)} delta ${w.deltaMs.toFixed(3)} ms  ci95 [${w.ci95[0].toFixed(3)}, ${w.ci95[1].toFixed(3)}]  floor ${w.floorMs.toFixed(3)}  ${w.verdict}${w.lowPower ? ' (low power)' : ''}  control ${row.control.reason}`);
  }
  return lines;
}

async function openLiveSession(s: PerfScenario): Promise<LiveSession> {
  const { closeOwnPageWithBrowser, enterWorld, gameUrl, paramArgs, sessionArgs, withToolDiagnostics } = await import('./lib/game-session.ts');
  const base = gameUrl({ role: 'perf', cb: 'perf-ablate', params: [] });
  const params = withToolDiagnostics(base, [['degmul', String(s.pins.degmul)], ['renderAdapt', String(s.pins.renderAdapt)], ...paramArgs()]);
  const url = gameUrl({ role: 'perf', cb: 'perf-ablate', params });
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'perf-ablate', needsStaff: true, timing: true, viewport: { width: 1568, height: 775 }, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  return { page: { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) }, close: async () => { /* the caller exits through exitAfterClosingOwnPages */ } };
}

export function defaultDeps(log: (s: string) => void): PerfAblateDeps {
  return { preflight: REFUSING_PREFLIGHT, openSession: openLiveSession, loadScenario: (n) => loadScenario(n), goto: (p, s) => gotoScenarioTask(p, s), readPins: (p, s) => readPinsTask(p, s), now: () => new Date(), log };
}

export async function main(argv: string[], deps?: PerfAblateDeps): Promise<number> {
  if (argv.includes('--list')) {
    for (const a of ABLATIONS) console.log(`${a.name.padEnd(18)} ${a.describe}\n${' '.repeat(18)} control: ${a.control.quantity}, must ${a.control.expect.kind === 'zero' ? 'reach 0' : `drop by ${a.control.expect.frac * 100}%`}`);
    return 0;
  }
  const log = (s: string): void => { console.error(s); };
  let opts: AblateOptions;
  try { opts = parseArgs(argv); } catch (e) { log(`[perf-ablate] ${(e as Error).message}`); log('usage: perf-ablate --scenario <name> --ablate a,b [--slices 12] [--slice-ms 4000] [--json] | --list'); return EXIT_USAGE; }
  const { result, exitCode } = await runAblate(opts, deps ?? defaultDeps(log));
  if (result) {
    if (opts.json) console.log(JSON.stringify(result, null, 2));
    else for (const l of formatSummary(result)) console.log(l);
  }
  return exitCode;
}

// Run only as the entry point: the tests import parseArgs / runAblate.
if (process.argv[1] && /perf-ablate\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[perf-ablate] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    if (process.argv.includes('--list') || code === EXIT_PREFLIGHT_ERROR || code === EXIT_PREFLIGHT_SKIP || code === EXIT_USAGE) process.exit(code);
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
