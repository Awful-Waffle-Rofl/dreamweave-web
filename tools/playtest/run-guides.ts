/**
 * run-guides: play quest guides live. Plans each selected guide from a playbook (tools/playtest/planner.ts) and runs the plans against a LOCAL or SIM
 * shard with the agent TEST build (tools/playtest/executor.ts), then writes report.json and summary.md under verification/playtest/<utc>-<label>/.
 *
 * Usage: npx tsx tools/playtest/run-guides.ts --character "<Developer-access character>" --playbook <file>
 *          (--guide a,b | --list <file> | --all | --tier A|B|C | --chain <file>)
 *          [--repeat N] [--stop-on-fail] [--optional] [--shard i/n] [--retries 1] [--guide-timeout-s <n>] [--step-timeout-s <n>]
 *          [--resume <report.json>] [--plan-only] [--allow-unknown-sha] [--label <name>] [--out <dir>]
 *          [--attach <cdp>] [--command @test|/test] [--profile <p>] [--port <vite port>] [--chat-source daemon|page] [--run-timeout-s <n>] [--help]
 * Env:   the same as phase0-gate.ts (AC_ACCOUNT / AC_PASSWORD / AC_BRIDGE, AC_BASE, AC_ATTACH, AC_CHARACTER, AC_DW_FILES_DIR, AC_BROWSER_PROFILE_DIR).
 *
 *   --guide / --list / --all / --tier   which guides (exactly one of these or --chain). --list reads ids from a file (newlines, commas or spaces; # comments).
 *   --chain <file>   run a chain (tools/playtest/chains/onboarding.json): reset every listed guide once, track only the first, and after each guide assert it
 *                    complete and that the server now tracks the next. With --repeat N the chain runs N rounds, each from a fresh reset; the summary shows rounds held and the streak. Not combinable with --shard or --resume.
 *   --repeat N       run the whole selection N times (flake hunting); --stop-on-fail stops at the first failed guide (a chain: at the end of the first round that did not hold).
 *   --shard i/n      this machine's share of the selection (every n-th guide from the i-th): run n sim jobs, one per shard.
 *   --retries N      full retries of a failed guide, each with fresh setup (default 1); a guide that holds on a retry is flagged flaky.
 *   --guide-timeout-s  per-guide budget; default min(1800, 120 + 90 * actions). --step-timeout-s: how long one assertion is polled (default 90).
 *   --resume <report.json>  keep that report's guide records and run only the selected guides it lacks (use it after exit 2).
 *   --plan-only      print the plans and the coverage table and exit 0: no browser, no shard, no character needed.
 *   --allow-unknown-sha  the guides sha check is strict (a ping without guidesSha=, or with `none`, exits 2); this accepts those and only warns.
 *
 * Exit: 0 at least one guide held (pass or wired) and none failed | 1 a guide failed | 2 usage, setup, the /test gate closed, a guides sha mismatch, or the
 *       batch aborted (server lost; the report is resumable) | 3 not the agent TEST build | 4 guides were selected and none held (all skipped: nothing
 *       was verified; summary.md opens with a warning) | 10 live preflight skip.
 * A guide is `pass` only when its plan is `full`; with any shortcut it is `wired`. See tools/playtest/report.ts for the report and classifications.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { findDaemon } from '../ac-agent/client.ts';
import { REPO } from '../lib/game-session.ts';
import { runLive } from '../lib/perf-preflight.ts';
import { defaultGuideTimeoutMs, runBatch, runChain, type BatchOptions, type BatchResult, type ExecPorts } from './executor.ts';
import { formatCoverage } from './plan-guides.ts';
import { loadPlaybookFile, PlaybookError, type GuideTier, type Playbook } from './playbook.ts';
import { coverageRow, planGuide, planGuides, planLines, selectGuides, type Plan, type Selection } from './planner.ts';
import { senderProblem, shardTargetProblem, withDeadline, wrongBuildHint } from './phase0-gate-lib.ts';
import { buildReport, loadReport, ReportError, renderSummary, runDirName, writeReport, type Report } from './report.ts';
import { EXIT, makeDumpFailure, redactSecrets, utcStamp } from './runner-core.ts';
import { loadChainFile, parseGuideList, parseShard, shardSlice, stepStampReader, gateStampReader, guideReadStamps, ChainError } from './run-data.ts';
import { openPlaytestSession, SessionResources } from './session.ts';
import { DEFAULT_COMMAND } from './shard-control.ts';

export class UsageError extends Error {}

export interface RunArgs {
  character: string | null;
  playbook: string;
  selection: Selection;
  listFile: string | null;
  chain: string | null;
  repeat: number;
  stopOnFail: boolean;
  optional: boolean;
  shard: { i: number; n: number } | null;
  retries: number;
  guideTimeoutS: number | null;
  stepTimeoutS: number;
  resume: string | null;
  planOnly: boolean;
  allowUnknownSha: boolean;
  label: string;
  out: string | null;
  attach: string | undefined;
  command: string;
  profile: string;
  port: number;
  chatSource: 'daemon' | 'page';
  runTimeoutS: number | null;
  help: boolean;
}

export const USAGE = [
  'usage: npx tsx tools/playtest/run-guides.ts --character "<Developer-access character>" --playbook <file> (--guide a,b | --list <file> | --all | --tier A|B|C | --chain <file>)',
  '         [--repeat N] [--stop-on-fail] [--optional] [--shard i/n] [--retries 1] [--guide-timeout-s <n>] [--step-timeout-s <n>] [--resume <report.json>] [--plan-only]',
  '         [--allow-unknown-sha] [--label <name>] [--out <dir>] [--attach <cdp>] [--command @test|/test] [--profile <p>] [--port <n>] [--chat-source daemon|page] [--run-timeout-s <n>]',
  'exit: 0 held, 1 a guide failed, 2 usage / setup / sha mismatch / batch aborted (resumable), 3 wrong build, 4 nothing held (all skipped), 10 preflight skip',
].join('\n');

const VALUE_FLAGS = new Set(['character', 'playbook', 'guide', 'list', 'tier', 'chain', 'repeat', 'shard', 'retries', 'guide-timeout-s', 'step-timeout-s', 'resume', 'label', 'out', 'attach', 'command', 'profile', 'port', 'chat-source', 'run-timeout-s']);
const BOOL_FLAGS = new Set(['all', 'stop-on-fail', 'optional', 'plan-only', 'allow-unknown-sha', 'help']);

function intFlag(name: string, v: string, min: number, max: number): number {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new UsageError(`--${name} must be an integer ${min}-${max} (got ${v})`);
  return n;
}

function numFlag(name: string, v: string, min: number): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min) throw new UsageError(`--${name} must be a number of at least ${min} (got ${v})`);
  return n;
}

/** Parse argv. A flag takes its value from the next argument or from `--flag=value`; a value never starts with `--`. Throws UsageError. */
export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): RunArgs {
  const vals = new Map<string, string>();
  const bools = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new UsageError(`unexpected argument ${a}`);
    const eq = a.indexOf('=');
    const name = a.slice(2, eq < 0 ? undefined : eq);
    if (BOOL_FLAGS.has(name)) { if (eq >= 0) throw new UsageError(`--${name} takes no value`); bools.add(name); continue; }
    if (!VALUE_FLAGS.has(name)) throw new UsageError(`unknown option ${a}`);
    const v = eq >= 0 ? a.slice(eq + 1) : argv[i + 1];
    if (v === undefined || v === '' || (eq < 0 && v.startsWith('--'))) throw new UsageError(`--${name} needs a value`);
    if (eq < 0) i++;
    vals.set(name, v);
  }
  const help = bools.has('help');
  const get = (k: string): string | undefined => vals.get(k);

  const command = get('command') ?? DEFAULT_COMMAND;
  if (command !== '@test' && command !== '/test') throw new UsageError(`--command must be @test or /test (got ${command})`);
  const chatSource = get('chat-source') ?? 'daemon';
  if (chatSource !== 'daemon' && chatSource !== 'page') throw new UsageError(`--chat-source must be daemon or page (got ${chatSource})`);

  const selection: Selection = {};
  const chosen: string[] = [];
  if (get('guide') !== undefined) {
    const ids = get('guide')!.split(',').map((s) => s.trim()).filter((s) => s !== '');
    if (ids.length === 0) throw new UsageError('--guide needs at least one id');
    selection.ids = ids;
    chosen.push('--guide');
  }
  if (get('list') !== undefined) chosen.push('--list');
  if (bools.has('all')) { selection.all = true; chosen.push('--all'); }
  if (get('tier') !== undefined) {
    const t = get('tier')!;
    if (t !== 'A' && t !== 'B' && t !== 'C') throw new UsageError(`--tier must be A, B or C (got ${t})`);
    selection.tier = t as GuideTier;
    chosen.push('--tier');
  }
  if (get('chain') !== undefined) chosen.push('--chain');

  const out: RunArgs = {
    character: get('character') ?? env.AC_CHARACTER ?? null,
    playbook: get('playbook') ?? '',
    selection,
    listFile: get('list') ?? null,
    chain: get('chain') ?? null,
    repeat: get('repeat') === undefined ? 1 : intFlag('repeat', get('repeat')!, 1, 100),
    stopOnFail: bools.has('stop-on-fail'),
    optional: bools.has('optional'),
    shard: null,
    retries: get('retries') === undefined ? 1 : intFlag('retries', get('retries')!, 0, 5),
    guideTimeoutS: get('guide-timeout-s') === undefined ? null : numFlag('guide-timeout-s', get('guide-timeout-s')!, 10),
    stepTimeoutS: get('step-timeout-s') === undefined ? 90 : numFlag('step-timeout-s', get('step-timeout-s')!, 5),
    resume: get('resume') ?? null,
    planOnly: bools.has('plan-only'),
    allowUnknownSha: bools.has('allow-unknown-sha'),
    label: get('label') ?? 'run',
    out: get('out') ?? null,
    attach: get('attach') ?? env.AC_ATTACH ?? undefined,
    command,
    profile: get('profile') ?? 'playtest-run',
    port: get('port') === undefined ? 3231 : intFlag('port', get('port')!, 1024, 65535),
    chatSource,
    runTimeoutS: get('run-timeout-s') === undefined ? null : numFlag('run-timeout-s', get('run-timeout-s')!, 60),
    help,
  };
  if (get('shard') !== undefined) {
    out.shard = parseShard(get('shard')!);
    if (out.shard === null) throw new UsageError(`--shard must be i/n with 1 <= i <= n (got ${get('shard')})`);
  }
  if (help) return out;
  if (out.playbook === '') throw new UsageError('--playbook is required');
  if (chosen.length !== 1) throw new UsageError('give exactly one of --guide, --list, --all, --tier, --chain');
  if (out.chain !== null) {
    if (out.shard !== null) throw new UsageError('--chain cannot be combined with --shard: the guides depend on each other');
    if (out.resume !== null) throw new UsageError('--chain cannot be combined with --resume: a chain starts again from its first guide');
    if (out.optional) throw new UsageError('--chain cannot be combined with --optional');
  }
  return out;
}

/** The guide ids to run, in order: the selection, then this shard's share. `readFile` is injectable for tests. */
export function selectIds(args: RunArgs, pb: Playbook, readFile: (path: string) => string = (p) => readFileSync(p, 'utf8')): string[] {
  const sel: Selection = args.listFile !== null ? { ids: parseGuideList(readFile(args.listFile)) } : args.selection;
  if (sel.ids !== undefined && sel.ids.length === 0) throw new UsageError(`${args.listFile} lists no guide id`);
  const ids = selectGuides(pb, sel);
  return args.shard ? shardSlice(ids, args.shard) : ids;
}

function clientSha(): string {
  try { return execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'unknown'; } catch { return 'unknown'; }
}

/** Overall run ceiling: every guide's budget over all its attempts and rounds, plus a quarter hour of setup, capped at 8 h. */
/** The three stamp readers a run hands the executor: classification (readStamps), the gate erase set (gateStamps) and what earlier chain guides read (guideReads). */
export function stampReaders(pb: Playbook, plans: readonly Plan[]): Pick<BatchOptions, 'readStamps' | 'gateStamps' | 'guideReads'> {
  return { readStamps: stepStampReader(pb), gateStamps: gateStampReader(pb, new Map(plans.map((p) => [p.guideId, p]))), guideReads: guideReadStamps(pb) };
}

export function defaultRunTimeoutS(plans: readonly Plan[], args: Pick<RunArgs, 'retries' | 'repeat' | 'guideTimeoutS'>): number {
  const per = plans.reduce((s, p) => s + (args.guideTimeoutS !== null ? args.guideTimeoutS * 1000 : defaultGuideTimeoutMs(p)), 0);
  return Math.min(8 * 3600, Math.ceil((per * (args.retries + 1) * args.repeat) / 1000) + 900);
}

async function main(): Promise<number> {
  let args: RunArgs;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) {
    if (!(e instanceof UsageError)) throw e;
    console.error(`${e.message}\n${USAGE}`);
    return EXIT.SETUP;
  }
  if (args.help) { console.log(USAGE); return EXIT.PASS; }

  let pb: Playbook;
  let plans: Plan[];
  let chainSpec: ReturnType<typeof loadChainFile> | null = null;
  try {
    pb = loadPlaybookFile(args.playbook);
    if (args.chain !== null) {
      chainSpec = loadChainFile(args.chain, pb);
      plans = chainSpec.links.map((l) => planGuide(pb, l.id, { includeOptional: false }));
    } else plans = planGuides(pb, selectIds(args, pb), { includeOptional: args.optional });
  } catch (e) {
    console.error(e instanceof PlaybookError ? `${args.playbook}: ${e.message}` : e instanceof ChainError || e instanceof UsageError ? e.message : `cannot plan: ${(e as Error).message}`);
    return EXIT.SETUP;
  }
  if (plans.length === 0) { console.error('the selection is empty (this shard has no guide?)'); return EXIT.SETUP; }

  if (args.planOnly) {
    for (const p of plans) { for (const l of planLines(p)) console.log(l); console.log(''); }
    for (const l of formatCoverage(plans.map(coverageRow))) console.log(l);
    return EXIT.PASS;
  }
  if (!args.character) { console.error(`--character (or AC_CHARACTER) is required: the Developer-access character the run plays\n${USAGE}`); return EXIT.SETUP; }
  const character = args.character;
  let resume: Report | null = null;
  if (args.resume !== null) {
    try { resume = loadReport(args.resume); } catch (e) { console.error(`cannot resume from ${args.resume}: ${e instanceof ReportError ? e.message : (e as Error).message}`); return EXIT.SETUP; }
    if (resume.server.playbookSha !== pb.guidesSha) { console.error(`${args.resume} was made from playbook ${resume.server.playbookSha}, but this playbook is ${pb.guidesSha}: its records do not describe these guides`); return EXIT.SETUP; }
  }
  const buildHint = wrongBuildHint(process.env, !!process.env.AC_BASE);
  const refused = shardTargetProblem([{ label: 'AC_URL', value: process.env.AC_URL }, { label: 'AC_BASE', value: process.env.AC_BASE }, { label: 'AC_BRIDGE', value: process.env.AC_BRIDGE }]);
  if (refused) { console.error(refused); return EXIT.SETUP; }
  if (findDaemon(args.profile)) { console.error(`a daemon for profile "${args.profile}" is already running: stop it first (npx tsx tools/ac-agent/cli.ts stop --profile ${args.profile}) or pass --profile`); return EXIT.SETUP; }

  const runMs = (args.runTimeoutS ?? defaultRunTimeoutS(plans, args)) * 1000;
  const runDir = args.out !== null ? resolve(args.out) : join(REPO, 'verification', 'playtest', runDirName(utcStamp(), args.label));
  const startedAt = new Date().toISOString();
  const body = async (): Promise<number> => {
    const resources = new SessionResources();
    const inner = async (signal: { expired: boolean }): Promise<number> => {
      const opened = await openPlaytestSession({ port: args.port, attach: args.attach, profile: args.profile, character, chatSource: args.chatSource, command: args.command, resources, signal, buildHint });
      if (!opened.ok) return opened.exit;
      const { page, readIdentity, control, agent } = opened.session;
      const noSend = await readIdentity().then(senderProblem, (e: Error) => `could not read the page: ${e.message}`);
      if (noSend) { console.error(`cannot send /test lines: ${noSend}`); return EXIT.SETUP; }

      const ports: ExecPorts = {
        control, agent, log: (l) => console.log(l),
        dumpFailure: (key, step, detail, chat) => makeDumpFailure(page, join(runDir, key))(redactSecrets(step), redactSecrets(detail), chat.map(redactSecrets)),
      };
      const header = { runId: runDirName(startedAt.replace(/[:.]/g, '-'), args.label), label: args.label, startedAt, guidesSha: null as string | null, playbookSha: pb.guidesSha, clientSha: clientSha(), character };
      const onProgress: NonNullable<BatchOptions['onProgress']> = (guides, pending, aborted) => writeReport(runDir, buildReport(header, guides, aborted, pending));
      const opts: BatchOptions = {
        playbookSha: pb.guidesSha, allowUnknownSha: args.allowUnknownSha, stopOnFail: args.stopOnFail, repeat: args.repeat, resume, retries: args.retries,
        stepMs: args.stepTimeoutS * 1000, guideTimeoutMs: args.guideTimeoutS === null ? undefined : args.guideTimeoutS * 1000, ...stampReaders(pb, plans),
        shouldStop: () => signal.expired, onProgress, onServerChecked: (sha) => { header.guidesSha = sha; },
      };
      const r: BatchResult = chainSpec !== null
        ? await runChain(chainSpec, new Map(plans.map((p) => [p.guideId, p])), ports, opts)
        : await runBatch(plans, ports, opts);
      header.guidesSha = r.guidesSha;
      const report = buildReport(header, r.guides, r.aborted, r.pending);
      writeReport(runDir, report);
      for (const l of renderSummary(report)) console.log(l);
      if (r.guides.length > 0 && !r.guides.some((g) => g.result === 'pass' || g.result === 'wired')) console.error('[run] WARNING: no guide held, so this run verified nothing');
      console.log(`[run] report: ${join(runDir, 'report.json')}`);
      if (r.aborted) console.error(redactSecrets(`[run] ABORTED: ${r.aborted.reason}`) + (chainSpec === null ? `\n[run] resume with: --resume ${join(runDir, 'report.json')}` : '\n[run] a chain starts again from its first guide (--resume does not apply)'));
      return r.exit;
    };
    try {
      return await withDeadline(runMs, (signal) => inner(signal).catch((e) => { console.error(redactSecrets(`run failed: ${(e as Error).stack ?? e}`)); return EXIT.SETUP; }),
        () => { console.error(`the run did not finish within ${Math.round(runMs / 1000)} s (--run-timeout-s); the report so far is in ${runDir}`); return EXIT.SETUP; }, 135_000);
    } finally {
      await resources.close(args.profile);
    }
  };
  return runLive(() => body());
}

if (process.argv[1] && /run-guides\.ts$/.test(process.argv[1])) {
  main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(EXIT.SETUP); });
}
