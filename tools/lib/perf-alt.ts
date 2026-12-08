/**
 * The alt-PC one-command run: argument parsing, the flag mapping from the main-PC wrapper (tools/perf-alt.ts) to the alt-side command
 * (tools/perf-lab-alt.ts), the environment the alt side gives its children, and the words used to report an exit code. Everything here is pure (no
 * process, no files) so tests/verify-perf-lab-alt-command.ts can pin it. Procedure: docs/perf-lab.md section 7.
 *
 * Exit-code convention (perf-lab, from tools/perf-ab.ts): 0 a result was written; 3 floor not complete yet / interrupted
 * (NOT a failure of the run: see describeExit); 10 preflight skip (the machine was busy or the owner was active); 2 error; 64 bad arguments;
 * 75 another tool holds the account.
 */
import { IDLE_MIN_ENV } from './perf-preflight.ts';

export const EXIT_USAGE = 64;
/** The directory (relative to the synced work dir) the alt command writes into and the wrapper pulls back. */
export const OUT_DIR = 'perf-out';
export const DEFAULT_SCENARIO = 'dungeon-1';
/** Neutral stand-ins: the real perf account and character are passed with --account and --character, never written into the repo. */
export const DEFAULT_ACCOUNT = 'perfbench';
export const DEFAULT_CHARACTER = 'Perf Bench Alt';
export const DEFAULT_TOWN = 'Shoushi';
export const DEFAULT_POOL = 20;
export const DEFAULT_BUDGET_MIN = 70;
export const DEFAULT_SERVER_PORT = 9000;
export const DEFAULT_BRIDGE_PORT = 9090;
export const DEFAULT_EDGE_PORT = 9345;
export const DEFAULT_EDGE_PROFILE = 'dw-perf';
export const DEFAULT_DATS_DIR = "/mnt/c/Turbine/Asheron's Call";
export const DEFAULT_WAIT = '5m';
/** The env var the wrapper reads for the main PC's LAN address, so the address never has to live in the repo or be typed on every run. */
export const SERVER_HOST_ENV = 'PERF_ALT_SERVER_HOST';
/** The login password comes from this variable and nowhere else: there is no default (the account name is NOT used), and its absence is an error. */
export const PASSWORD_ENV = 'AC_PASSWORD';
/** The refusal for --base/--cand. */
export const AB_UNSUPPORTED = 'A/B on the alt PC is not supported yet: the synced tree has no git history, so there is no second rev to compare against. Build the alt floor with this command (A/A) and compare candidates elsewhere';
/** perf-ab gets its budget plus this long as a hard ceiling (`timeout`): a run that ignores its own budget is killed, not waited for. */
export const AB_CEILING_SLACK_MIN = 10;
/** The altpc lease budget is the perf-ab budget plus this: build, Edge start, dat import, character and the cleanup all happen inside it. */
export const LEASE_SLACK_MIN = 30;
/** Hard ceilings, in seconds, for the steps before perf-ab. */
export const PREFLIGHT_TIMEOUT_S = 120;
export const EDGE_START_TIMEOUT_S = 400;
export const EDGE_STOP_TIMEOUT_S = 90;
/**
 * The Edge stop on the signal path (altpc's budget `timeout` sent TERM, and it SIGKILLs this process 30 s later): TERM + this ceiling + a 3 s kill-after
 * + the bridge group's 1 s grace must fit inside that window, or the bridge outlives the run.
 */
export const EDGE_STOP_SIGNAL_TIMEOUT_S = 20;
export const EDGE_STOP_SIGNAL_KILL_AFTER_S = 3;
export const STEP_KILL_AFTER_S = 30;
export const PREP_TIMEOUT_S = 1200;
/** perf-ab itself refuses a pool below this (tools/perf-ab.ts MIN_AA_POOL); checked here so a bad value stops before anything starts on the alt PC. */
export const MIN_POOL = 20;

export interface AltOptions {
  scenario: string;
  label: string;
  pool: number;
  budgetMin: number;
  /** Hard ceiling for perf-ab, minutes. */
  timeoutMin: number;
  /** A directory NAME under perf-out. */
  floorsDir: string;
  /** PERF_IDLE_MIN_SECS for the run; null leaves the preflight default. */
  idleMin: number | null;
  account: string;
  character: string;
  town: string;
  serverHost: string;
  serverPort: number;
  bridgePort: number;
  edgePort: number;
  edgeProfile: string;
  datsDir: string;
  prepOnly: boolean;
  dryRun: boolean;
  help: boolean;
}

export interface WrapperOptions {
  alt: AltOptions;
  /** How long altpc waits for the perf lease (altpc --wait). */
  wait: string;
  ownerPresent: boolean;
  dryRun: boolean;
  help: boolean;
}

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
const WAIT_RE = /^[1-9][0-9]*[smh]$/;
// The character name is typed into the game's create screen: letters, spaces, apostrophes and hyphens, as the game itself allows.
const CHAR_RE = /^[A-Za-z][A-Za-z '-]{1,31}$/;
// The account is the login name (and the default password): a plain identifier.
const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

export const ALT_USAGE = `usage: perf-lab-alt --server-host <ACE host> [options]      (or set ${SERVER_HOST_ENV})
  --scenario <a[,b]>      scenario(s) to run (default ${DEFAULT_SCENARIO}; scenarios in the other perf session's areas are NOT refused, see docs/perf-lab.md section 7)
  --label <l>             run label, a directory name under the runs dir (default alt-aa-<scenario>)
  --pool <n>              A/A pool size, integer >= ${MIN_POOL} (default ${DEFAULT_POOL})
  --budget-min <n>        perf-ab budget in minutes (default ${DEFAULT_BUDGET_MIN})
  --timeout-min <n>       hard ceiling for perf-ab in minutes (default budget + ${AB_CEILING_SLACK_MIN})
  --floors-dir <name>     floors directory name under ${OUT_DIR}/ (default floors)
  --idle-min <secs>       ${IDLE_MIN_ENV} for this run (0 = owner present; default: the preflight default)
  --account <a>           login account (default ${DEFAULT_ACCOUNT}); the password is read from ${PASSWORD_ENV}, which must be set (no default)
  --character <name>      character (default ${DEFAULT_CHARACTER}); --town <town> its starting town (default ${DEFAULT_TOWN})
  --server-port <n> --bridge-port <n> --edge-port <n> --edge-profile <name>   (defaults ${DEFAULT_SERVER_PORT} ${DEFAULT_BRIDGE_PORT} ${DEFAULT_EDGE_PORT} ${DEFAULT_EDGE_PROFILE})
  --dats-dir <WSL path>   the alt PC's client dats (default ${DEFAULT_DATS_DIR}); /mnt/<drive>/... is also handed to the browser as <DRIVE>:\\...
  --prep-only             stop after the build, dat import and character step
  --dry-run               print the plan and exit 0 without starting anything
exit: perf-ab's exit code passes through. 3 = floor NOT complete yet, NOT a failure; 10 = preflight skip; 2 = error; 64 = bad arguments; 75 = account held.`;

export const WRAPPER_USAGE = `usage: npm run perf:alt -- --server-host <ACE host> [alt options] [--owner-present] [--wait 5m] [--dry-run]
  Runs the alt-PC lab on the other PC through \`altpc run\` (needs \`altpc\` on PATH) and pulls ${OUT_DIR}/ back.
  ${PASSWORD_ENV}   the perf account's password, in the environment (required for a real run; it is passed to the alt PC with altpc --env)
  --owner-present   the owner is at the alt PC: run with ${IDLE_MIN_ENV}=0 (the alt PC's own idle gate stays as configured)
  --wait <dur>      how long altpc waits for the perf lease (default ${DEFAULT_WAIT}; for example 90s, 5m, 1h)
  every other flag goes to the alt-side command: run \`npx tsx tools/perf-lab-alt.ts --help\` for the list.`;

class Args {
  constructor(private readonly argv: string[]) {}
  i = 0;
  more(): boolean { return this.i < this.argv.length; }
  flag(): string { return this.argv[this.i++]!; }
  value(f: string): string {
    const v = this.argv[this.i++];
    if (v === undefined || (v.startsWith('--') && v.length > 2)) throw new Error(`${f} needs a value`);
    return v;
  }
}

function posInt(f: string, v: string, min = 1): number {
  if (!/^\d+$/.test(v) || Number(v) < min) throw new Error(`${f} must be an integer >= ${min}, got ${JSON.stringify(v)}`);
  return Number(v);
}
function port(f: string, v: string): number {
  const n = posInt(f, v, 1024);
  if (n > 65535) throw new Error(`${f} must be a port between 1024 and 65535, got ${v}`);
  return n;
}

export function defaultAltOptions(): AltOptions {
  return {
    scenario: DEFAULT_SCENARIO, label: '', pool: DEFAULT_POOL, budgetMin: DEFAULT_BUDGET_MIN, timeoutMin: 0, floorsDir: 'floors', idleMin: null,
    account: DEFAULT_ACCOUNT, character: DEFAULT_CHARACTER, town: DEFAULT_TOWN, serverHost: '', serverPort: DEFAULT_SERVER_PORT, bridgePort: DEFAULT_BRIDGE_PORT,
    edgePort: DEFAULT_EDGE_PORT, edgeProfile: DEFAULT_EDGE_PROFILE, datsDir: DEFAULT_DATS_DIR, prepOnly: false, dryRun: false, help: false,
  };
}

/** The flags both commands share. Returns true when `f` was one of them (its value consumed). */
function altFlag(o: AltOptions, f: string, a: Args): boolean {
  switch (f) {
    case '--scenario': o.scenario = a.value(f); return true;
    case '--label': o.label = a.value(f); return true;
    case '--base': case '--cand': throw new Error(AB_UNSUPPORTED);
    case '--pool': o.pool = posInt(f, a.value(f)); return true;
    case '--budget-min': o.budgetMin = posInt(f, a.value(f)); return true;
    case '--timeout-min': o.timeoutMin = posInt(f, a.value(f)); return true;
    case '--floors-dir': o.floorsDir = a.value(f); return true;
    case '--idle-min': { const v = a.value(f); if (!/^\d+(\.\d+)?$/.test(v)) throw new Error(`--idle-min must be a non-negative number of seconds, got ${JSON.stringify(v)}`); o.idleMin = Number(v); return true; }
    case '--account': o.account = a.value(f); return true;
    case '--character': o.character = a.value(f); return true;
    case '--town': o.town = a.value(f); return true;
    case '--server-host': o.serverHost = a.value(f); return true;
    case '--server-port': o.serverPort = port(f, a.value(f)); return true;
    case '--bridge-port': o.bridgePort = port(f, a.value(f)); return true;
    case '--edge-port': o.edgePort = port(f, a.value(f)); return true;
    case '--edge-profile': o.edgeProfile = a.value(f); return true;
    case '--dats-dir': o.datsDir = a.value(f); return true;
    case '--prep-only': o.prepOnly = true; return true;
    default: return false;
  }
}

/** Fill the defaults that depend on other values and refuse what cannot work, so a bad invocation stops before anything starts on the alt PC. */
function finishAlt(o: AltOptions, env: NodeJS.ProcessEnv): AltOptions {
  if (!o.serverHost && env[SERVER_HOST_ENV]) o.serverHost = env[SERVER_HOST_ENV]!;
  if (o.help) return o;
  if (!o.serverHost) throw new Error(`--server-host <the machine running ACE> is required (or set ${SERVER_HOST_ENV}); no address is built in`);
  if (!HOST_RE.test(o.serverHost)) throw new Error(`--server-host ${JSON.stringify(o.serverHost)} is not a host name or address`);
  const scenarios = o.scenario.split(',');
  if (scenarios.some((s) => !NAME_RE.test(s))) throw new Error(`--scenario ${JSON.stringify(o.scenario)}: one or more comma-separated scenario names ([A-Za-z0-9._-])`);
  if (o.pool < MIN_POOL) throw new Error(`--pool must be an integer >= ${MIN_POOL} (perf-ab refuses a smaller floor pool), got ${o.pool}`);
  if (!o.label) o.label = `alt-aa-${scenarios.join('_')}`;
  if (!NAME_RE.test(o.label)) throw new Error(`--label ${JSON.stringify(o.label)} must be a directory name ([A-Za-z0-9._-], starting with a letter or digit)`);
  if (!NAME_RE.test(o.floorsDir) || o.floorsDir === '..' || o.floorsDir.includes('..')) throw new Error(`--floors-dir ${JSON.stringify(o.floorsDir)} must be a plain directory name under ${OUT_DIR}/, no slashes or ..`);
  if (!ACCOUNT_RE.test(o.account)) throw new Error(`--account ${JSON.stringify(o.account)} is not a plain account name`);
  if (!CHAR_RE.test(o.character)) throw new Error(`--character ${JSON.stringify(o.character)}: letters, spaces, apostrophes and hyphens, 2-32 characters, starting with a letter`);
  if (!/^[A-Za-z][A-Za-z '-]*$/.test(o.town)) throw new Error(`--town ${JSON.stringify(o.town)} is not a town name`);
  if (!NAME_RE.test(o.edgeProfile)) throw new Error(`--edge-profile ${JSON.stringify(o.edgeProfile)} is not a profile name`);
  if (!/^\/[^\0\r\n]+$/.test(o.datsDir)) throw new Error(`--dats-dir ${JSON.stringify(o.datsDir)} must be an absolute WSL path`);
  if (o.timeoutMin === 0) o.timeoutMin = o.budgetMin + AB_CEILING_SLACK_MIN;
  if (o.timeoutMin <= o.budgetMin) throw new Error(`--timeout-min (${o.timeoutMin}) must exceed --budget-min (${o.budgetMin}): the ceiling is for a run that overruns its budget`);
  return o;
}

/** Parse the alt-side command's arguments. Throws Error with a one-line reason; the caller prints it with ALT_USAGE and exits 64. */
export function parseAltArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): AltOptions {
  const o = defaultAltOptions();
  const a = new Args(argv);
  while (a.more()) {
    const f = a.flag();
    if (f === '--help' || f === '-h') o.help = true;
    else if (f === '--dry-run') o.dryRun = true;
    else if (!altFlag(o, f, a)) throw new Error(`unknown argument ${JSON.stringify(f)}`);
  }
  return finishAlt(o, env);
}

/** Parse the main-PC wrapper's arguments: its own flags, and every alt flag (validated here too, so a typo costs nothing, not a lease and a sync). */
export function parseWrapperArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): WrapperOptions {
  const alt = defaultAltOptions();
  const w: WrapperOptions = { alt, wait: DEFAULT_WAIT, ownerPresent: false, dryRun: false, help: false };
  const a = new Args(argv);
  while (a.more()) {
    const f = a.flag();
    if (f === '--help' || f === '-h') w.help = true;
    else if (f === '--dry-run') w.dryRun = true;
    else if (f === '--owner-present') w.ownerPresent = true;
    else if (f === '--wait') {
      const v = a.value(f);
      if (!WAIT_RE.test(v)) throw new Error(`--wait must be a duration like 90s, 5m or 1h, got ${JSON.stringify(v)}`);
      w.wait = v;
    } else if (!altFlag(alt, f, a)) throw new Error(`unknown argument ${JSON.stringify(f)}`);
  }
  if (w.ownerPresent && alt.idleMin !== null && alt.idleMin !== 0) throw new Error(`--owner-present means ${IDLE_MIN_ENV}=0 and conflicts with --idle-min ${alt.idleMin}`);
  if (w.ownerPresent) alt.idleMin = 0;
  alt.help = w.help;
  w.alt = finishAlt(alt, env);
  return w;
}

/** The argv (after `tools/perf-lab-alt.ts`) that reproduces `o`: every value explicit, so the alt side never depends on its own defaults drifting. */
export function altArgv(o: AltOptions): string[] {
  const v = ['--server-host', o.serverHost, '--scenario', o.scenario, '--label', o.label];
  v.push('--pool', String(o.pool));
  v.push('--budget-min', String(o.budgetMin), '--timeout-min', String(o.timeoutMin), '--floors-dir', o.floorsDir);
  if (o.idleMin !== null) v.push('--idle-min', String(o.idleMin));
  v.push('--account', o.account, '--character', o.character, '--town', o.town, '--server-port', String(o.serverPort), '--bridge-port', String(o.bridgePort));
  v.push('--edge-port', String(o.edgePort), '--edge-profile', o.edgeProfile, '--dats-dir', o.datsDir);
  if (o.prepOnly) v.push('--prep-only');
  return v;
}

/** What a dry run prints in place of the password. */
export const PASSWORD_REDACTED = '<redacted>';

/** Null when the environment names a password, else the reason a real run cannot start. The account name is deliberately NOT a fallback. */
export function passwordProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env[PASSWORD_ENV]) return null;
  return `${PASSWORD_ENV} is not set: the perf account's password must come from the environment (there is no default, and the account name is not used). Set it for this command, for example ${PASSWORD_ENV}=... npm run perf:alt -- ...`;
}

/** The `altpc` invocation for the wrapper: the password rides as `--env` (altpc does not forward the environment on its own); the lease budget covers perf-ab's budget plus the build, Edge start, dat import, character and cleanup. */
export function altpcArgv(w: WrapperOptions, password: string): string[] {
  const o = w.alt;
  return [
    'run', '--kind', 'perf', '--budget', `${o.timeoutMin + LEASE_SLACK_MIN}m`, '--wait', w.wait, '--label', o.label,
    '--own-procs', 'msedge', '--env', `${PASSWORD_ENV}=${password}`, '--pull', OUT_DIR, '--', 'npx', 'tsx', 'tools/perf-lab-alt.ts', ...altArgv(o),
  ];
}

/** `/mnt/c/Turbine/x` -> `C:\Turbine\x`: the same directory spelled for the Windows browser. Null when the path is not under /mnt/<drive>/. */
export function windowsPathOf(wsl: string): string | null {
  const m = /^\/mnt\/([a-z])(\/.*)?$/.exec(wsl);
  if (!m) return null;
  return `${m[1]!.toUpperCase()}:${(m[2] ?? '').replace(/\//g, '\\') || '\\'}`;
}

/**
 * The environment every step of the alt command runs with. It carries no secret: AC_PASSWORD is deliberately NOT set here (game-session defaults the
 * password to the account name, and passes an AC_PASSWORD from the caller's own environment straight through).
 */
export function altEnv(o: AltOptions, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const e: NodeJS.ProcessEnv = { ...base, PERF_HOST: 'alt', NODE_OPTIONS: '--max-old-space-size=4096' };
  // The hand-run script put ~/.local/bin first: tools the lab runs may live only there on the alt PC.
  if (base.HOME) {
    const bin = `${base.HOME}/.local/bin`;
    const parts = (base.PATH ?? '').split(':').filter(Boolean);
    if (!parts.includes(bin)) e.PATH = [bin, ...parts].join(':');
  }
  if (o.idleMin !== null) e[IDLE_MIN_ENV] = String(o.idleMin);
  e.AC_ACCOUNT = o.account;
  e.AC_BRIDGE = `ws://127.0.0.1:${o.bridgePort}`;
  e.AC_ATTACH = `http://127.0.0.1:${o.edgePort}`;
  e.AC_ACCOUNT_WAIT = '600';
  e.AC_DW_FILES_DIR = o.datsDir;
  const win = windowsPathOf(o.datsDir);
  if (win) e.AC_DW_FILES_DIR_BROWSER = win;
  return e;
}

/** The perf-ab argv for the run (an A/A floor build). `sha` is the synced tree's revision. */
export function perfAbArgv(o: AltOptions, sha: string, outDir: string): string[] {
  const common = ['--scenarios', o.scenario, '--runs-dir', `${outDir}/runs`, '--label', o.label, '--budget-min', String(o.budgetMin)];
  return ['--aa', '--base', sha, '--pool', String(o.pool), ...common, '--floors-dir', `${outDir}/${o.floorsDir}`];
}

export interface ExitReport {
  /** `ok` a result exists; `not-complete` exit 3 (not a failure); `skipped` exit 10; `failed` anything else. */
  kind: 'ok' | 'not-complete' | 'skipped' | 'failed';
  text: string;
}

/** What an exit code means for a step. */
export function describeExit(step: string, code: number): ExitReport {
  if (code === 0) return { kind: 'ok', text: `${step} finished: a result was written` };
  if (step === 'perf-ab' && code === 3) {
    return {
      kind: 'not-complete',
      text: 'perf-ab exit 3: NOT a failure. The floor is not complete yet (the pool was not reached: the budget ran out or the run was interrupted). The partial pool is saved: run again with the same --label and --floors-dir to extend it',
    };
  }
  if (code === 10) return { kind: 'skipped', text: `${step} exit 10: the preflight skipped the run (the machine was busy, or the owner was active within the idle window). Nothing was measured; retry later or pass --owner-present` };
  if (code === 64) return { kind: 'failed', text: `${step} exit 64: bad arguments` };
  if (code === 75) return { kind: 'failed', text: `${step} exit 75: another tool holds the perf account (or altpc could not run); retry later` };
  if (code === 78) return { kind: 'failed', text: `${step} exit 78: the account lacks the staff access level the lab needs (a Developer-level account is required; see docs/perf-lab.md section 7)` };
  if (code === 124 || code === 137) return { kind: 'failed', text: `${step} exit ${code}: it hit its time ceiling and was killed` };
  if (code === 143 || code === 130) return { kind: 'failed', text: `${step} exit ${code}: it was interrupted by a signal` };
  if (code === 2) return { kind: 'failed', text: `${step} exit 2: error (the lines above this one say what)` };
  return { kind: 'failed', text: `${step} exit ${code}: failed` };
}

export interface StepRecord { step: string; code: number; seconds: number }

/** The last lines the alt command prints: one per step, then one RESULT line that a reader (or a script) can find without scrolling. */
export function finalLines(records: StepRecord[], finalCode: number): string[] {
  const L = records.map((r) => `[perf-lab-alt] step ${r.step}: exit ${r.code} after ${r.seconds} s`);
  const last = records[records.length - 1];
  const rep = describeExit(last ? last.step : 'perf-lab-alt', finalCode);
  const word = rep.kind === 'ok' ? 'OK' : rep.kind === 'not-complete' ? 'NOT COMPLETE (not a failure)' : rep.kind === 'skipped' ? 'SKIPPED' : 'FAILED';
  L.push(`[perf-lab-alt] RESULT: ${word} (exit ${finalCode}): ${rep.text}`);
  return L;
}
