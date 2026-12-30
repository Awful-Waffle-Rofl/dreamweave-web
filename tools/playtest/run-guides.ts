/**
 * run-guides: play quest guides live. Plans each selected guide from a playbook (tools/playtest/planner.ts) and runs the plans against a LOCAL or SIM
 * shard with the agent TEST build (tools/playtest/executor.ts), then writes report.json and summary.md under verification/playtest/<utc>-<label>/.
 *
 * Usage: npx tsx tools/playtest/run-guides.ts --character "<Developer-access character>" --playbook <file>
 *          (--guide a,b | --list <file> | --all | --tier A|B|C | --chain <file>)
 *          [--repeat N] [--stop-on-fail] [--optional] [--travel] [--pickups] [--strict] [--shard i/n] [--retries 1] [--guide-timeout-s <n>] [--step-timeout-s <n>]
 *          [--resume <report.json>] [--plan-only] [--allow-unknown-sha] [--label <name>] [--out <dir>]
 *          [--attach <cdp>] [--command @test|/test] [--profile <p>] [--port <vite port>] [--chat-source daemon|page] [--run-timeout-s <n>]
 *          [--sessions N] [--viewport WxH] [--render] [--dist <dir>] [--rebuild] [--no-samples] [--no-walk-trace] [--no-reload-lb] [--headed] [--help]
 * Env:   the same as phase0-gate.ts (AC_ACCOUNT / AC_PASSWORD / AC_BRIDGE, AC_BASE, AC_ATTACH, AC_CHARACTER, AC_DW_FILES_DIR, AC_BROWSER_PROFILE_DIR),
 *        and with --sessions N the other sessions' logins: AC_ACCOUNT_2..N, AC_PASSWORD_2..N (default: the account name), AC_CHARACTER_2..N (default: the account's only character).
 *
 *   --guide / --list / --all / --tier   which guides (exactly one of these or --chain). --list reads ids from a file (newlines, commas or spaces; # comments).
 *   --chain <file>   run a chain (tools/playtest/chains/onboarding.json): reset every listed guide once, track only the first, and after each guide assert it
 *                    complete and that the server now tracks the next. With --repeat N the chain runs N rounds, each from a fresh reset; the summary shows rounds held and the streak. Not combinable with --shard or --resume.
 *   --repeat N       run the whole selection N times (flake hunting); --stop-on-fail stops at the first failed guide (a chain: at the end of the first round that did not hold).
 *   --shard i/n      this machine's share of the selection (every n-th guide from the i-th): run n sim jobs, one per shard.
 *   --retries N      full retries of a failed guide, each with fresh setup (default 1); a guide that holds on a retry is flagged flaky.
 *   --travel         in-step gotos become a real walk: `/test navto` plus the agent following the route (the goto stays as the fallback and runs when the walk fails;
 *                    setup gotos stay teleports). --pickups: stamp and hasItem leaves that have a known ground source (schema 2 playbook) are picked up for real (`locate item`,
 *                    `regen item` once, `ac_pick_up`); the Phase 1 action stays as the fallback. A step where a fallback ran makes its guide `wired`, never `pass`.
 *   --strict         STRICT run (tools/playtest/strict.ts): implies --travel --pickups --optional. After setup no skip verb (goto, give, spawn, kill, stamp, regen, reset) is sent, no
 *                    fallback runs (it fails the guide as class `strict`, reason `fallback:<why>`), a stuck walk fails instead of re-teleporting, and a missing pickup waits up to
 *                    120 s for the item (`locate item`) instead of respawning it. The report is labelled STRICT. Not combinable with --chain (a hand-over is a goto).
 *                    Every strict run first sends `@god` for each session (level 999, god skills; also with --no-run-setup), so no run depends on what an earlier one
 *                    left the shared character in. There is no option to turn it off.
 *   --guide-timeout-s  per-guide budget; default min(1800, 120 + 90 * actions) plus 600 per travel action, at most 3600. --step-timeout-s: how long one assertion is polled (default 90).
 *   --resume <report.json>  keep that report's guide records and run only the selected guides it lacks (use it after exit 2).
 *   --plan-only      print the plans and the coverage table and exit 0: no browser, no shard, no character needed.
 *   --allow-unknown-sha  the guides sha check is strict (a ping without guidesSha=, or with `none`, exits 2); this accepts those and only warns.
 *   --sessions N     PARALLEL: one browser, one served copy of the game (the agent test bundle, built once), N tabs, each logged in as its own account (AC_ACCOUNT,
 *                    AC_ACCOUNT_2..N), each with its own ac-agent daemon and shard control. Session k plays shard k/N of the selection (after --shard, if given) and the
 *                    results are merged into ONE report.json / summary.md (each guide record gets a `session`). A chain with N > 1 needs --repeat >= 2: every session
 *                    runs the whole chain, and the rounds are split between them (session k plays rounds k, k+N, ...). Default 1 = a single run, exactly as before.
 *   --viewport WxH   the tab size; default 640x400 with --sessions > 1 (about 180 MB less per session), else the tools' usual size.
 *   --render         draw the world. With --sessions > 1 the pages run in the agent test build's no-draw mode (`norender=1`: no draw loop, so a headless tab stops
 *                    costing about 4 cores of software rendering; failure screenshots draw one frame on demand); --render turns that off. One session draws, as before.
 *   --dist <dir>     serve this already built agent test bundle (default with --sessions > 1: build the worktree into dist/playtest/<stamp>, reused while HEAD, tracked changes
 *                    and the VITE_ and ACJS_ env are unchanged; --rebuild forces a build). A diagnostics-on TEST build: never deploy it. With --sessions 1 and --dist the same static server serves the single run.
 *   --attackable     a strict run sets the character so monsters do target it (PropertyBool.Attackable true). Without it every strict run first sets it false, also with
 *                    --no-run-setup, and summary.md says the character was protected.
 *   --run-setup <f>  a strict run first makes sure the character holds the configured items and has the configured blocking flags clear (run-setup.ts; default tools/playtest/run-setup.json:
 *                    the Facility Hub Portal Gem, and the Training Academy's RecallsDisabled flag, which leaves the server's nav with no recall). --no-run-setup leaves it out. A command
 *                    the server does not confirm exits 2.
 *   --headed         ask the sim job manager to restart the job's browser HEADED (a visible window on the owner's desktop) before the pages open (tools/playtest/headed.ts). For on-request observation
 *                    runs only: the machine must allow `headed` (SIM_BROWSER_CAPS) and the job must be `sim submit --class exclusive`. A refusal or a missing capability exits 2: never falls back to headless.
 *   --no-reload-lb   setup normally sends `reload lb <hex>[,<hex>..]` (strict runs only; the landblocks of what the guide kills, picks up or works and of its enter sets, realm 0 only,
 *                    at most 16 ids per action) so each attempt starts in a fresh world; this leaves it out, for a server without the verb (WaffleACE#2736), which fails setup with ERR otherwise.
 *   --no-walk-trace  do not stream the walker's console lines (`[walk] ...`) to stdout, no step heartbeat, and no partial console.txt when the run is cut off (default on; tools/playtest/walk-trace.ts).
 *   --no-samples     do not write samples.jsonl (total PSS and CPU of the run's process tree, plus a `browser` block read over DevTools: CPU per process type and per session tab, and Windows memory when the browser is a Windows process; one line a minute, Linux or WSL only).
 *
 * Exit: 0 at least one guide held (pass or wired) and none failed or data-gap | 1 a guide failed | 2 usage, setup, the /test gate closed, a guides sha mismatch, or the
 *       batch aborted (server lost; the report is resumable) | 3 not the agent TEST build | 4 guides were selected and none held (all skipped: nothing
 *       was verified; summary.md opens with a warning) | 5 no guide failed but at least one ended `data-gap` (the lever-door data names nothing that
 *       opens a door the step needs: summary.md lists it under "Missing data: guide steps to fix", a finding on the guide step, not a walker defect) | 10 live preflight skip.
 * A guide is `pass` only when its plan is `full`; with any shortcut it is `wired`. See tools/playtest/report.ts for the report and classifications.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { findDaemon } from '../ac-agent/client.ts';
import { REPO } from '../lib/game-session.ts';
import { runLive } from '../lib/perf-preflight.ts';
import { defaultGuideTimeoutMs, exitFor, parkedRecord, runBatch, runChain, type BatchOptions, type BatchResult, type ExecPorts } from './executor.ts';
import { openAllSessions, sessionTag } from './parallel-open.ts';
import {
  effectiveSessions, effectiveViewport, initialPending, maskLogins, MAX_SESSIONS, ParallelError, ParallelReport, parseSessionLogins, parseViewport, resumeSlice, roundsForSession, sessionIds, sessionLines,
  sessionProfile, type SessionLogin, type Viewport, firstSha,
} from './parallel.ts';
import { attachBrowserSampling, runCleanup, SIGNAL_STOP_CAP_MS, startSampler, STOP_CAP_MS } from './sampler.ts';
import { formatCoverage } from './plan-guides.ts';
import { loadPlaybookFile, PlaybookError, type GuideTier, type Playbook } from './playbook.ts';
import { coverageRowFor, planGuide, planGuides, planLines, selectGuides, type Action, type Plan, type PlanOptions, type Selection } from './planner.ts';
import { senderProblem, shardTargetProblem, withDeadline, wrongBuildHint } from './phase0-gate-lib.ts';
import { buildReport, loadReport, recordKey, ReportError, renderSummary, runDirName, writeReport, type Report, type ReportHeader } from './report.ts';
import { EXIT, makeDumpFailure, redactSecrets, utcStamp, type AgentPort } from './runner-core.ts';
import { loadChainFile, parseGuideList, parseShard, shardSlice, stepReadsDetector, stepStampReader, gateStampReader, guideReadStamps, ChainError } from './run-data.ts';
import { decideKit, kitOptions, parseSheetLevel, planHasFight } from './fight.ts';
import { writeAttemptFiles } from './evidence.ts';
import { AttemptFlush, StepHeartbeat, WalkTrace } from './walk-trace.ts';
import { loadDialogRules, makePopupPort } from './popups.ts';
import { applyGodMode, applyRunSetup, GOD_LEVEL, loadRunSetup, protectionFlag, RunSetupError, withRunSetup, type RunSetup, type RunSetupPorts } from './run-setup.ts';
import { playtestUrlParams, SessionResources } from './session.ts';
import { DEFAULT_COMMAND } from './shard-control.ts';
import { openAfterHeaded, realHeadedDeps } from './headed.ts';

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
  /** `--travel`: in-step gotos become `navto` + agent `travel` (the goto stays as the fallback). */
  travel: boolean;
  /** `--pickups`: stamp and hasItem leaves with a known ground source become a real pickup (the Phase 1 action stays as the fallback). */
  pickups: boolean;
  /** `--strict`: no shortcut after setup (see strict.ts); implies optional, travel and pickups. */
  strict: boolean;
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
  /** Tabs (accounts) played in parallel; 1 = a single run, unchanged. */
  sessions: number;
  /** The tab size when given; see effectiveViewport for the default. */
  viewport: Viewport | null;
  /** An already built agent test bundle to serve. */
  dist: string | null;
  rebuild: boolean;
  /** `--render`: draw the world even with several sessions. false = the default (no-draw with more than one session). */
  render: boolean;
  samples: boolean;
  /** The walker's console lines streamed to stdout as they arrive, a heartbeat while a step is pending, and a partial console.txt when a signal ends the run. Default on; `--no-walk-trace` turns it off. */
  walkTrace: boolean;
  /** A strict run's setup reloads the landblocks of what the plan kills, picks up or works and of its enter sets (`reload lb`); `--no-reload-lb` turns it off, for a server without the verb (WaffleACE#2736). Default on; a plain run never sends it. */
  reloadLb: boolean;
  /** `--headed`: ask the job manager for a headed browser before the pages open (headed.ts). */
  headed: boolean;
  /** `--dialog-rules <file>`: the Yes/No rules of the page's dialog policy (a JSON array of { text: regex, button }); null = none, so every Yes/No is answered No. */
  dialogRules: string | null;
  /** `--run-setup <file>`: the run setup config (run-setup.ts); null = the tracked default. */
  runSetup: string | null;
  /** `--no-run-setup`: a strict run skips the setup (clearing blocking flags, holding the configured items). */
  noRunSetup: boolean;
  /** `--attackable`: a strict run leaves monsters able to target the character; without it the run makes the character untargetable first. */
  attackable: boolean;
  help: boolean;
}

/** One session as the run setup needs it: its shard control, its appraise, the character's name, and the `[sN]` tag its lines carry in a parallel run ('' for one session). */
export interface RunSetupSession {
  control: RunSetupPorts['control'];
  appraise?: RunSetupPorts['appraise'];
  who: string;
  tag: string;
}

/**
 * The run setup of a STRICT run (run-setup.ts): only when `args.strict && !args.noRunSetup`, load the config, apply it to every session (clearing its flags) and add its items to
 * that session's kit. Returns the kits to run with (the input, untouched, when the setup is off) or `{ exit: EXIT.SETUP }` after printing why: a config that does not load, or a
 * command the server did not confirm.
 */
export async function prepareRunSetup<E>(
  args: Pick<RunArgs, 'strict' | 'noRunSetup' | 'runSetup'> & Partial<Pick<RunArgs, 'attackable'>>,
  sessions: readonly RunSetupSession[],
  kits: ReadonlyArray<{ extraSetup: Action[]; kitEquip: E[] } | null>,
  io: { log(line: string): void; error(line: string): void },
  load: (path?: string) => RunSetup = loadRunSetup,
): Promise<{ exit: number } | { kits: Array<{ extraSetup: Action[]; kitEquip: E[] } | null> }> {
  if (!args.strict) return { kits: [...kits] };
  let cfg: RunSetup = { items: [], clearFlags: [] };
  if (!args.noRunSetup) {
    try { cfg = load(args.runSetup ?? undefined); } catch (e) { io.error((e as Error).message); return { exit: EXIT.SETUP }; }
  }
  // The targeting flag is the run's own, whatever the file lists: protected unless --attackable.
  const own = protectionFlag(args.attackable === true);
  const flags: RunSetup = { ...cfg, clearFlags: [...cfg.clearFlags.filter((f) => f.property !== own.property), own] };
  const out = [...kits];
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i];
    const pre = s.tag === '' ? '' : `${s.tag} `;
    try { await applyRunSetup(flags, { control: s.control, appraise: s.appraise, who: s.who, log: (l) => io.log(`${pre}${l}`) }); } catch (e) {
      if (!(e instanceof RunSetupError)) throw e;
      io.error(`${pre}run setup failed: ${e.message}`);
      return { exit: EXIT.SETUP };
    }
    if (!args.noRunSetup) out[i] = withRunSetup(out[i], cfg);
  }
  return { kits: out };
}

/** Whether this run sets the page's dialog policy and sweeps popups after each action: `--dialog-rules` was given, or the run is `--strict` (a strict run answers every popup). */
/** How often, and how far apart, a strict run reads the sheet again while it does not yet show the level `@god` sets. */
const GOD_SHEET_READS = 5;
const GOD_SHEET_WAIT_MS = 1_000;

/** What `readCharacters` needs of a session. */
export interface CharacterSession {
  control: Pick<RunSetupPorts['control'], 'admin'>;
  agent: Pick<AgentPort, 'characterSheet'>;
  who: string;
  tag: string;
}

/**
 * The characters as the run will use them. A strict run first makes each session's character a god (run-setup.ts `applyGodMode`, whatever the setup file says), then
 * reads every sheet, so the level in the report, the kit and every give and wield see the same character. A strict run fails here when `@god` was not confirmed or
 * the page still does not show the god level.
 */
export async function readCharacters(
  strict: boolean,
  sessions: readonly CharacterSession[],
  io: { log(line: string): void; error(line: string): void },
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<{ exit: number } | { sheets: Array<{ sheet: string } | { error: string }> }> {
  const pre = (s: CharacterSession): string => (s.tag === '' ? '' : `${s.tag} `);
  if (strict) {
    for (const s of sessions) {
      try { await applyGodMode({ control: s.control, log: (l) => io.log(`${pre(s)}${l}`) }); } catch (e) {
        io.error(`${pre(s)}run setup failed: ${(e as Error).message}`);
        return { exit: EXIT.SETUP };
      }
    }
  }
  const sheets = await Promise.all(sessions.map((s) => readSheetWithin(s.agent, SHEET_READ_MS)));
  if (!strict) return { sheets };
  const levelOf = (r: { sheet: string } | { error: string }): number | null => ('sheet' in r ? parseSheetLevel(r.sheet) : null);
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i];
    for (let n = 1; levelOf(sheets[i]) !== GOD_LEVEL && n < GOD_SHEET_READS; n++) {
      await sleep(GOD_SHEET_WAIT_MS);
      sheets[i] = await readSheetWithin(s.agent, SHEET_READ_MS);
    }
    const last = sheets[i];
    if (levelOf(last) !== GOD_LEVEL) {
      io.error(`${pre(s)}run setup failed: @god was confirmed, but the page does not show level ${GOD_LEVEL}: ${'error' in last ? last.error : `level ${levelOf(last) ?? 'not on the sheet'}`}`);
      return { exit: EXIT.SETUP };
    }
    io.log(`${pre(s)}[run] character: ${s.who} (level ${levelOf(last)}), god mode`);
  }
  return { sheets };
}

/** What a run does when its own time limit passes: the records of the attempts in flight are written first, then it says where the report is. */
export function onRunDeadline(flushAll: (tagged: string, why: string) => void, runMs: number, runDir: string, error: (line: string) => void): () => number {
  return () => {
    flushAll('time limit', 'the run reached its time limit (--run-timeout-s)');
    error(`the run did not finish within ${Math.round(runMs / 1000)} s (--run-timeout-s); the report so far is in ${runDir}`);
    return EXIT.SETUP;
  };
}

/** How long run start waits for one session's character sheet before it goes on without it. */
export const SHEET_READ_MS = 15_000;

/**
 * The character sheet of a session, or `{ error }` (a throw, or no answer within `ms`). A level that cannot be read is simply left out of the report; the strict kit
 * choice treats an `error` as it always did (a run with fights fails, one without only warns). Never hangs run start on a wedged daemon.
 */
export function readSheetWithin(agent: Pick<AgentPort, 'characterSheet'>, ms: number): Promise<{ sheet: string } | { error: string }> {
  return withDeadline<{ sheet: string } | { error: string }>(
    ms,
    () => agent.characterSheet().then((sheet) => ({ sheet }), (e: Error) => ({ error: e.message })),
    () => ({ error: `no answer within ${Math.round(ms / 1000)} s` }),
  );
}

export function wantsDialogPolicy(args: Pick<RunArgs, 'dialogRules' | 'strict'>): boolean { return args.dialogRules !== null || args.strict; }

/** A session whose dialog policy could not be set: a warning for a plain run (popups are simply not handled), a SETUP failure for a strict one (a strict pass would hide unanswered popups). */
export function dialogPolicyFailureIsSetup(args: Pick<RunArgs, 'strict'>): boolean { return args.strict; }

export const USAGE = [
  'usage: npx tsx tools/playtest/run-guides.ts --character "<Developer-access character>" --playbook <file> (--guide a,b | --list <file> | --all | --tier A|B|C | --chain <file>)',
  '         [--repeat N] [--stop-on-fail] [--optional] [--travel] [--pickups] [--strict] [--shard i/n] [--retries 1] [--guide-timeout-s <n>] [--step-timeout-s <n>] [--resume <report.json>] [--plan-only]',
  '         [--allow-unknown-sha] [--label <name>] [--out <dir>] [--attach <cdp>] [--command @test|/test] [--profile <p>] [--port <n>] [--chat-source daemon|page] [--run-timeout-s <n>]',
  '         [--sessions N] [--viewport WxH] [--render] [--dist <dir>] [--rebuild] [--no-samples] [--no-walk-trace] [--no-reload-lb] [--headed]   (N tabs, one account each: AC_ACCOUNT, AC_ACCOUNT_2..N)',
  '         [--dialog-rules <file>]   (JSON array of { "text": "<regex>", "button": "Yes" }: how Yes/No dialogs are answered; none = No)',
  'exit: 0 held, 1 a guide failed, 2 usage / setup / sha mismatch / batch aborted (resumable), 3 wrong build, 4 nothing held (all skipped), 5 data-gap (a guide step needs data the playbook lacks; none failed), 10 preflight skip',
].join('\n');

const VALUE_FLAGS = new Set(['character', 'playbook', 'guide', 'list', 'tier', 'chain', 'repeat', 'shard', 'retries', 'guide-timeout-s', 'step-timeout-s', 'resume', 'label', 'out', 'attach', 'command', 'profile', 'port', 'chat-source', 'dialog-rules', 'run-setup', 'run-timeout-s', 'sessions', 'viewport', 'dist']);
const BOOL_FLAGS = new Set(['all', 'stop-on-fail', 'optional', 'travel', 'pickups', 'strict', 'plan-only', 'allow-unknown-sha', 'rebuild', 'render', 'no-samples', 'no-walk-trace', 'no-reload-lb', 'headed', 'no-run-setup', 'attackable', 'help']);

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
  if (bools.has('attackable') && !bools.has('strict')) throw new UsageError('--attackable needs --strict: only a strict run sets whether monsters target the character');
  if (get('run-setup') !== undefined && !bools.has('strict')) throw new UsageError('--run-setup needs --strict: only a strict run applies a run setup (a plain run would ignore the file, even a misspelt one)');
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
    optional: bools.has('optional') || bools.has('strict'),
    travel: bools.has('travel') || bools.has('strict'),
    pickups: bools.has('pickups') || bools.has('strict'),
    strict: bools.has('strict'),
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
    sessions: get('sessions') === undefined ? 1 : intFlag('sessions', get('sessions')!, 1, MAX_SESSIONS),
    viewport: null,
    dist: get('dist') ?? null,
    rebuild: bools.has('rebuild'),
    render: bools.has('render'),
    samples: !bools.has('no-samples'),
    walkTrace: !bools.has('no-walk-trace'),
    reloadLb: !bools.has('no-reload-lb'),
    headed: bools.has('headed'),
    dialogRules: get('dialog-rules') ?? null,
    runSetup: get('run-setup') ?? null,
    noRunSetup: bools.has('no-run-setup'),
    attackable: bools.has('attackable'),
    help,
  };
  if (get('viewport') !== undefined) {
    out.viewport = parseViewport(get('viewport')!);
    if (out.viewport === null) throw new UsageError(`--viewport must be WxH in pixels, 200-4096 each (got ${get('viewport')})`);
  }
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
    if (out.strict) throw new UsageError('--chain cannot be combined with --strict: a chain hand-over is a goto, which a strict run refuses');
    if (out.optional) throw new UsageError('--chain cannot be combined with --optional');
    if (out.sessions > 1 && out.repeat < 2) throw new UsageError(`--chain with --sessions ${out.sessions} runs the whole chain on every session and splits the rounds between them: give --repeat of at least 2 (a single round cannot be shared)`);
  }
  return out;
}

/** A resumed report keeps its guide records, so it must have the same strictness as this run: a strict label over plain records (or the reverse) would misstate what `pass` means. */
export function resumeMatchesStrict(resume: Pick<Report, 'strict'>, args: Pick<RunArgs, 'strict'>): boolean {
  return (resume.strict === true) === args.strict;
}

/** The planner's options for a run's flags (a chain overrides includeOptional: it never plans optional steps). */
export function planOptions(args: Pick<RunArgs, 'optional' | 'travel' | 'pickups'> & { strict?: boolean; reloadLb?: boolean }): PlanOptions {
  // No `weaponWcid`: the kit is not known at plan time. The kit `give` is spliced into every attempt's setup by the executor (`ExecOptions.extraSetup`, before the gate's phase flips to play) once the runner has read the character's skills.
  return { includeOptional: args.optional, ...(args.travel ? { travel: true } : {}), ...(args.pickups ? { pickups: true } : {}), ...(args.strict ? { strict: true } : {}), ...(args.reloadLb && args.strict ? { reloadLb: true } : {}) };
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
export function stampReaders(pb: Playbook, plans: readonly Plan[]): Pick<BatchOptions, 'readStamps' | 'readsDetector' | 'gateStamps' | 'guideReads'> {
  return { readStamps: stepStampReader(pb), readsDetector: stepReadsDetector(pb), gateStamps: gateStampReader(pb, new Map(plans.map((p) => [p.guideId, p]))), guideReads: guideReadStamps(pb) };
}

export function defaultRunTimeoutS(plans: readonly Plan[], args: Pick<RunArgs, 'retries' | 'repeat' | 'guideTimeoutS'> & { strict?: boolean }): number {
  const per = plans.reduce((s, p) => s + (args.guideTimeoutS !== null ? args.guideTimeoutS * 1000 : defaultGuideTimeoutMs(p, args.strict === true)), 0);
  return Math.min(8 * 3600, Math.ceil((per * (args.retries + 1) * args.repeat) / 1000) + 900);
}

/** One session's share of the run: its plans, its rounds (a chain), its daemon profile and its login (null for a single run). */
interface SessionSpec { k: number; plans: Plan[]; rounds: number; profile: string; login: SessionLogin | null }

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
  let ids: string[];
  let chainSpec: ReturnType<typeof loadChainFile> | null = null;
  try {
    pb = loadPlaybookFile(args.playbook);
    if (args.chain !== null) {
      chainSpec = loadChainFile(args.chain, pb);
      ids = chainSpec.links.map((l) => l.id);
      plans = chainSpec.links.map((l) => planGuide(pb, l.id, { ...planOptions(args), includeOptional: false }));
    } else { ids = selectIds(args, pb); plans = planGuides(pb, ids, planOptions(args)); }
  } catch (e) {
    console.error(e instanceof PlaybookError ? `${args.playbook}: ${e.message}` : e instanceof ChainError || e instanceof UsageError ? e.message : `cannot plan: ${(e as Error).message}`);
    return EXIT.SETUP;
  }
  if (args.pickups && pb.schema < 2) console.error('note: --pickups has no effect on a schema 1 playbook (no carriers or items)');
  if (plans.length === 0) { console.error('the selection is empty (this shard has no guide?)'); return EXIT.SETUP; }

  if (args.planOnly) {
    for (const p of plans) { for (const l of planLines(p)) console.log(l); console.log(''); }
    for (const l of formatCoverage(plans.map((p) => coverageRowFor(p, planOptions(args))))) console.log(l);
    return EXIT.PASS;
  }
  let resume: Report | null = null;
  if (args.resume !== null) {
    try { resume = loadReport(args.resume); } catch (e) { console.error(`cannot resume from ${args.resume}: ${e instanceof ReportError ? e.message : (e as Error).message}`); return EXIT.SETUP; }
    if (!resumeMatchesStrict(resume, args)) { console.error(`${args.resume} was a ${resume.strict === true ? 'STRICT' : 'plain'} run, so --resume must ${resume.strict === true ? 'also pass' : 'not pass'} --strict: its records would otherwise carry the wrong label`); return EXIT.SETUP; }
    if (resume.server.playbookSha !== pb.guidesSha) { console.error(`${args.resume} was made from playbook ${resume.server.playbookSha}, but this playbook is ${pb.guidesSha}: its records do not describe these guides`); return EXIT.SETUP; }
  }
  // Nothing but parked guides: the run is over before any browser, login or character. (A chain stops at its parked link, in runChain.)
  if (chainSpec === null && plans.every((p) => p.parked !== undefined)) return reportParked(args, pb, plans, resume);
  // Parallel: never more sessions than there is work to share (guides, or the rounds of a chain).
  const n = effectiveSessions(args.sessions, chainSpec !== null ? args.repeat : plans.filter((p) => p.parked === undefined).length);
  if (n < args.sessions) console.log(`[run] --sessions ${args.sessions}: only ${n} session${n === 1 ? '' : 's'} opened, there is no work for more`);
  let logins: SessionLogin[] = [];
  if (n > 1) {
    try { logins = parseSessionLogins(process.env, n, args.character); } catch (e) {
      if (!(e instanceof ParallelError)) throw e;
      console.error(`${e.message}\n${USAGE}`);
      return EXIT.SETUP;
    }
  } else if (!args.character) { console.error(`--character (or AC_CHARACTER) is required: the Developer-access character the run plays\n${USAGE}`); return EXIT.SETUP; }
  const character = args.character ?? '';
  const buildHint = wrongBuildHint(process.env, !!process.env.AC_BASE);
  const refused = shardTargetProblem([{ label: 'AC_URL', value: process.env.AC_URL }, { label: 'AC_BASE', value: process.env.AC_BASE }, { label: 'AC_BRIDGE', value: process.env.AC_BRIDGE }]);
  if (refused) { console.error(refused); return EXIT.SETUP; }

  // Each session's share: guides split by the shard rule, or (a chain) the whole chain with its rounds split.
  const planById = new Map(plans.map((p) => [p.guideId, p]));
  const specs: SessionSpec[] = [];
  const shares = sessionShares(plans, n);
  for (let k = 1; k <= n; k++) {
    specs.push({
      k, profile: sessionProfile(args.profile, k, n), login: n > 1 ? logins[k - 1] : null,
      plans: chainSpec !== null || n === 1 ? plans : shares[k - 1].map((id) => planById.get(id)!),
      rounds: chainSpec !== null ? (n === 1 ? args.repeat : roundsForSession(args.repeat, k, n)) : args.repeat,
    });
  }
  for (const sp of specs) {
    if (findDaemon(sp.profile)) { console.error(`a daemon for profile "${sp.profile}" is already running: stop it first (npx tsx tools/ac-agent/cli.ts stop --profile ${sp.profile}) or pass --profile`); return EXIT.SETUP; }
  }

  const perSessionS = specs.map((sp) => defaultRunTimeoutS(sp.plans, { retries: args.retries, repeat: sp.rounds, guideTimeoutS: args.guideTimeoutS, strict: args.strict }));
  const runMs = (args.runTimeoutS ?? Math.min(8 * 3600, Math.max(...perSessionS) + 300 * (n - 1))) * 1000;
  const runDir = runDirOf(args);
  const startedAt = new Date().toISOString();
  const viewport = effectiveViewport(args.viewport, n);
  const header: ReportHeader = { runId: runDirName(startedAt.replace(/[:.]/g, '-'), args.label), label: args.label, startedAt, guidesSha: null, playbookSha: pb.guidesSha, clientSha: clientSha(), character, ...(args.strict ? { strict: true } : {}) };
  const tag = (k: number): string => sessionTag(k, n);
  const mask = (t: string): string => redactSecrets(n > 1 ? maskLogins(t, logins) : t);

  const body = async (): Promise<number> => {
    // `shared` holds what every session uses (the browser of a parallel run, its static server); each session has its own resources (tab, daemon).
    const shared = new SessionResources();
    const sessionRes = specs.map(() => new SessionResources());
    // The attempt in flight of each session, for the partial console.txt a signal writes (walk-trace.ts).
    const flushers: AttemptFlush[] = [];
    const sampler = args.samples ? startSampler({ file: join(runDir, 'samples.jsonl') }) : null;
    // A parallel run's report text fields go through the same mask as the log lines (maskReportText: free text only): session passwords never reach disk. One session: unchanged.
    const write = (r: Report): void => writeReport(runDir, r, undefined, n > 1 ? mask : null);
    const inner = async (signal: { expired: boolean }): Promise<number> => {
      const gate = await openAfterHeaded({ headed: args.headed, attach: args.attach, envAttach: process.env.AC_ATTACH, deps: () => realHeadedDeps(), log: (l) => console.log(l), error: (l) => console.error(l) }, () => openAllSessions({
        specs, character, attach: args.attach, port: args.port, viewport, dist: args.dist, rebuild: args.rebuild, urlParams: playtestUrlParams(n, args.render ? true : null), chatSource: args.chatSource, command: args.command,
        signal, buildHint, shared, sessionRes, mask,
      }));
      if ('stop' in gate) return gate.stop;
      const all = gate.value;
      if (!all.ok) return all.exit;
      const opened = all.sessions;
      if (sampler) await attachBrowserSampling(sampler, { tabs: opened.map((o, i) => ({ session: specs[i].k, page: o.session.page })), attach: args.attach });
      if (n > 1) {
        header.character = opened.map((o) => o.session.character).join(', ');
        header.sessions = opened.map((o, i) => ({ session: specs[i].k, character: o.session.character }));
        for (const l of sessionLines(logins, specs.map((sp) => sp.plans.length), opened.map((o) => o.session.character))) console.log(l);
        console.log(`[run] boot to world: ${opened.map((o, i) => `s${specs[i].k} ${Math.round(o.bootMs / 1000)} s`).join(', ')}`);
      }
      // Every session must be able to send its /test and @ lines: god mode, just below, is the first.
      for (let i = 0; i < opened.length; i++) {
        const noSend = await opened[i].session.readIdentity().then(senderProblem, (e: Error) => `could not read the page: ${e.message}`);
        if (noSend) { console.error(`${tag(specs[i].k)} cannot send /test lines: ${noSend}`); return EXIT.SETUP; }
      }
      // A strict run makes each character a god, then every sheet is read, once: the level goes in the report header (a walk that stalls at one level and not another
      // needs it), and the strict kit is chosen from it.
      const characters = await readCharacters(args.strict, opened.map((o, i) => ({ control: o.session.control, agent: o.session.agent, who: o.session.character, tag: n > 1 ? tag(specs[i].k) : '' })), { log: (l) => console.log(mask(l)), error: (l) => console.error(mask(l)) });
      if ('exit' in characters) return characters.exit;
      if (args.strict) header.godMode = true;
      const sheetReads = characters.sheets;
      const levels = sheetReads.map((r) => ('sheet' in r ? parseSheetLevel(r.sheet) : null));
      if (n > 1) header.sessions = opened.map((o, i) => ({ session: specs[i].k, character: o.session.character, level: levels[i] }));
      else if (levels[0] !== null) header.characterLevel = levels[0];
      // Popups: the page answers them by itself once its policy is set (OK-only at once, Yes/No by these rules, else No; Book and Examine closed).
      // Only a run that asks for it (--dialog-rules, or --strict, which a failed policy turns into a setup failure): every other run is exactly as before. A page without the policy
      // (a bundle that predates it, or a non-test build) is a warning for that session, not a setup failure.
      const policySessions = new Set<number>();
      let dialogRules: ReturnType<typeof loadDialogRules> = [];
      if (wantsDialogPolicy(args)) {
        try { dialogRules = args.dialogRules === null ? [] : loadDialogRules(args.dialogRules); } catch (e) { console.error((e as Error).message); return EXIT.SETUP; }
        for (let i = 0; i < opened.length; i++) {
          try { await makePopupPort(opened[i].session.page).setPolicy(dialogRules); policySessions.add(i); } catch (e) {
            if (dialogPolicyFailureIsSetup(args)) { console.error(mask(`${tag(specs[i].k)} cannot set the dialog policy, and a strict run needs it (popups would go unanswered): ${(e as Error).message}`)); return EXIT.SETUP; }
            console.warn(mask(`${tag(specs[i].k)} WARNING: no dialog policy for this session, popups are not handled: ${(e as Error).message}`));
          }
        }
      }

      // Strict: the kit. Auto Fight fights with the weapon wielded when it starts and wields nothing, so a character needs one it is trained in: read the sheet, pick from the
      // table (fight.ts KIT_TABLE), give it in every attempt's setup and equip it after. A session whose plans fight and that has no kit fails here, before any shard call.
      const kits: Array<ReturnType<typeof kitOptions> | null> = opened.map(() => null);
      if (args.strict) {
        for (let i = 0; i < opened.length; i++) {
          const d = decideKit(sheetReads[i], specs[i].plans.some((p) => p.parked === undefined && planHasFight(p)));
          if (d.fail !== null) { console.error(mask(`${tag(specs[i].k)} cannot run its fights: ${d.fail}`)); return EXIT.SETUP; }
          if (d.warn !== null) console.warn(mask(`${tag(specs[i].k)} WARNING: ${d.warn}`));
          if (d.kit !== null) { kits[i] = kitOptions(d.kit); console.log(mask(`${tag(specs[i].k)} kit: ${d.kit.items.map((k) => `${k.name} (${k.wcid})`).join(', ')} for ${d.kit.skill}`)); }
        }
      }

      // Strict: the run setup (run-setup.ts, the tracked run-setup.json). The character's blocking flags (the Training Academy's RecallsDisabled) are cleared once now, and the
      // configured items (the Facility Hub Portal Gem) join every attempt's setup after the guide's own `reset inv`. A command the server did not confirm is a setup failure.
      const prepared = await prepareRunSetup(args, opened.map((o, i) => ({ control: o.session.control, appraise: o.session.agent.appraise?.bind(o.session.agent), who: o.session.character, tag: n > 1 ? tag(specs[i].k) : '' })), kits, { log: (l) => console.log(mask(l)), error: (l) => console.error(mask(l)) });
      if ('exit' in prepared) return prepared.exit;
      if (args.strict) header.protection = args.attackable ? 'attackable' : 'protected';
      for (let i = 0; i < kits.length; i++) kits[i] = prepared.kits[i];

      const stamp = stampReaders(pb, plans);
      const merged = n > 1
        ? new ParallelReport({ order: ids, ...(chainSpec !== null ? { chain: { total: args.repeat, sessions: n } } : {}), header, write })
        : null;
      if (merged !== null) {
        for (const sp of specs) {
          const mine = resume === null ? [] : resumeSlice(resume, shares[sp.k - 1], 1, 1).guides;
          merged.init(sp.k, initialPending(sp.plans.map((p) => p.guideId), sp.rounds, new Set(mine.map((g) => recordKey(g.id, g.repeat)))), mine);
        }
      }
      const resultOf = async (i: number): Promise<BatchResult> => {
        const sp = specs[i];
        const { page, control, agent } = opened[i].session;
        const walkOut = (l: string): void => console.log(mask(n > 1 ? `${tag(sp.k)} ${l}` : l));
        const walk = args.walkTrace ? new WalkTrace({ write: walkOut }) : null;
        if (walk !== null) opened[i].session.pageLog.tap = (text, at) => walk.feed(text, at);
        const attemptFlush = new AttemptFlush({ evidence: opened[i].session.pageLog, console: args.walkTrace, write: (key, files) => { writeAttemptFiles(join(runDir, ...(n > 1 ? [`s${sp.k}`] : []), key), files, mask); } });
        flushers.push(attemptFlush);
        const ports: ExecPorts = {
          ...(args.walkTrace ? {
            stepWatch: new StepHeartbeat({ write: walkOut, ...(agent.bodyAt ? { bodyAt: () => agent.bodyAt!() } : {}), lastLine: () => walk?.lastLine() ?? null }),
          } : {}),
          attemptWatch: attemptFlush,
          control, agent, ...(policySessions.has(i) ? { popups: makePopupPort(page) } : {}), log: (l) => console.log(n > 1 ? `${tag(sp.k)} ${l}` : l),
          dumpFailure: (key, step, detail, chat) => makeDumpFailure(page, join(runDir, ...(n > 1 ? [`s${sp.k}`] : []), key))(mask(step), mask(detail), chat.map(mask)),
          // The attempt evidence (console.txt, records.json, travel-trace.jsonl), written for every attempt into the same directory as a failure's dump.
          evidence: opened[i].session.pageLog,
          saveAttemptFiles: async (key, files) => writeAttemptFiles(join(runDir, ...(n > 1 ? [`s${sp.k}`] : []), key), files, mask),
        };
        const onProgress: NonNullable<BatchOptions['onProgress']> = merged === null
          ? (guides, pending, aborted) => write(buildReport(header, guides, aborted, pending))
          : (guides, pending, aborted) => merged.update(sp.k, guides, pending, aborted);
        const opts: BatchOptions = {
          playbookSha: pb.guidesSha, weenieName: (wcid) => pb.weenies[String(wcid)]?.name ?? null, ...(kits[i] ?? {}), allowUnknownSha: args.allowUnknownSha, stopOnFail: args.stopOnFail, repeat: sp.rounds,
          resume: resume === null ? null : n > 1 ? resumeSlice(resume, shares[sp.k - 1], 1, 1) : resume, retries: args.retries, dialogRules,
          ...(args.strict ? { strict: true } : {}), ...(args.strict && pb.leverDoors !== undefined ? { leverDoors: pb.leverDoors } : {}), ...(args.strict && pb.spawns !== undefined ? { spawns: pb.spawns } : {}), guideRealm: (id: string) => pb.guides[id]?.realm, respawnReload: args.reloadLb, stepMs: args.stepTimeoutS * 1000, guideTimeoutMs: args.guideTimeoutS === null ? undefined : args.guideTimeoutS * 1000, ...stamp,
          shouldStop: () => signal.expired, onProgress, onServerChecked: (sha) => { header.guidesSha = header.guidesSha ?? sha; },
        };
        return chainSpec !== null
          ? runChain(chainSpec, new Map(plans.map((p) => [p.guideId, p])), ports, opts)
          : runBatch(sp.plans, ports, opts);
      };
      // Every session runs at once; one that throws is recorded as aborted and does not stop the others.
      const results = await Promise.all(specs.map((sp, i) => resultOf(i).catch((e: unknown): BatchResult | null => {
        if (n === 1) throw e; // a single session reports as it always did: the run failed
        console.error(mask(`${tag(sp.k)} session failed: ${(e as Error).stack ?? e}`));
        merged?.fail(sp.k, mask(`the session threw: ${(e as Error).message}`));
        return null;
      })));
      let guides: BatchResult['guides'];
      let aborted: BatchResult['aborted'];
      let pending: string[];
      let exit: number;
      if (merged === null) {
        const r = results[0];
        if (r === null) return EXIT.SETUP;
        header.guidesSha = r.guidesSha;
        guides = r.guides; aborted = r.aborted; pending = r.pending; exit = r.exit;
      } else {
        results.forEach((r, i) => { if (r !== null) merged.update(specs[i].k, r.guides, r.pending, r.aborted); });
        header.guidesSha = firstSha(results.map((r) => r?.guidesSha ?? null)) ?? header.guidesSha;
        const m = merged.merged();
        guides = m.guides; aborted = m.aborted; pending = m.pending;
        exit = results.some((r) => r === null) ? EXIT.SETUP : exitFor(guides, aborted);
      }
      const report = buildReport(header, guides, aborted, pending);
      write(report);
      for (const l of renderSummary(report)) console.log(l);
      if (guides.length > 0 && !guides.some((g) => g.result === 'pass' || g.result === 'wired')) console.error('[run] WARNING: no guide held, so this run verified nothing');
      console.log(`[run] report: ${join(runDir, 'report.json')}`);
      if (aborted) console.error(mask(`[run] ABORTED: ${aborted.reason}`) + (chainSpec === null ? `\n[run] resume with: --resume ${join(runDir, 'report.json')}` : '\n[run] a chain starts again from its first guide (--resume does not apply)'));
      return exit;
    };
    // The sampler first (its last line reads the browser, which is gone once the sessions close), then every session's daemon and tab, then the shared browser and
    // server. Runs once, from the end of the run or from a signal, whichever is first (the first caller's sampler cap applies: a signal uses the short one).
    let cleaned: Promise<void> | null = null;
    const cleanup = (stopCapMs: number = STOP_CAP_MS): Promise<void> => (cleaned ??= runCleanup(sampler, [...specs.map((sp, i) => () => sessionRes[i].close(sp.profile)), () => shared.closeShared()], stopCapMs));
    // Ctrl-C or a TERM: shut down what this run started (with --attach that includes every session's daemon, whose state file would block the next run), then exit 130.
    // Other listeners (the account lock, the preflight's process groups) run too; this one owns the exit.
    const flushAll = (tagged: string, why: string): void => {
      for (const f of flushers) { try { const k = f.flushPartial(why); if (k !== null) console.error(`[run] ${tagged}: wrote the partial records of ${k}`); } catch { /* the evidence is best effort */ } }
    };
    const onSignal = (sig: NodeJS.Signals): void => {
      console.error(`[run] ${sig}: shutting down the sessions`);
      flushAll(sig, `the run was ended by ${sig}`);
      void cleanup(SIGNAL_STOP_CAP_MS).catch(() => undefined).finally(() => process.exit(130));
    };
    const onInt = (): void => onSignal('SIGINT');
    const onTerm = (): void => onSignal('SIGTERM');
    process.once('SIGINT', onInt);
    process.once('SIGTERM', onTerm);
    try {
      return await withDeadline(runMs, (signal) => inner(signal).catch((e) => { console.error(mask(`run failed: ${(e as Error).stack ?? e}`)); return EXIT.SETUP; }),
        onRunDeadline(flushAll, runMs, runDir, (l) => console.error(l)), 135_000);
    } finally {
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
      await cleanup();
    }
  };
  return runLive(() => body());
}

/**
 * The guide ids of each of `n` sessions: the guides that will run, split by the shard rule, so no session is opened for parked ones; those are only recorded, and
 * the first session records them.
 */
export function sessionShares(plans: readonly Pick<Plan, 'guideId' | 'parked'>[], n: number): string[][] {
  const run = plans.filter((p) => p.parked === undefined).map((p) => p.guideId);
  const parked = plans.filter((p) => p.parked !== undefined).map((p) => p.guideId);
  return Array.from({ length: n }, (_, i) => [...sessionIds(run, i + 1, n), ...(i === 0 ? parked : [])]);
}

/** The run directory `--out` names, else a new one under verification/playtest. */
function runDirOf(args: RunArgs): string {
  return args.out !== null ? resolve(args.out) : join(REPO, 'verification', 'playtest', runDirName(utcStamp(), args.label));
}

/**
 * The report of a selection that is parked in full: every guide skipped with its reason, no session opened. A `--resume` report's records stand, as in any resumed
 * run, and a guide it already has is not recorded again. Exit as for those records.
 */
function reportParked(args: RunArgs, pb: Playbook, plans: readonly Plan[], resume: Report | null): number {
  const rounds = Math.max(1, args.repeat);
  const kept = resume?.guides ?? [];
  const done = new Set(kept.map((g) => recordKey(g.id, g.repeat)));
  const added = Array.from({ length: rounds }, (_, r) => plans.filter((p) => !done.has(recordKey(p.guideId, r + 1))).map((p) => parkedRecord(p, rounds > 1 ? r + 1 : undefined))).flat();
  const guides = [...kept, ...added];
  const startedAt = new Date().toISOString();
  const header: ReportHeader = { runId: runDirName(startedAt.replace(/[:.]/g, '-'), args.label), label: args.label, startedAt, guidesSha: resume?.server.guidesSha ?? null, playbookSha: pb.guidesSha, clientSha: clientSha(), character: args.character ?? resume?.character ?? '', ...(args.strict ? { strict: true } : {}) };
  const report = buildReport(header, guides, null, []);
  const runDir = runDirOf(args);
  writeReport(runDir, report);
  for (const l of renderSummary(report)) console.log(l);
  console.log(`[run] report: ${join(runDir, 'report.json')}`);
  return exitFor(guides, null);
}

if (process.argv[1] && /run-guides\.ts$/.test(process.argv[1])) {
  main().then((code) => process.exit(code), (e) => { console.error(e); process.exit(EXIT.SETUP); });
}
