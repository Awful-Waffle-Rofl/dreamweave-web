/**
 * perf-ab - base sha against candidate sha on named scenarios, with the owner's LEAN defaults (2026-12-04). Plan:
 * docs/superpowers/specs/2026-12-03-perf-lab-plan.md section 4 (PR6) and section 7. Procedure and rules: tools/lib/perf-ab-lib.ts header.
 *
 *   npx tsx tools/perf-ab.ts --base <rev> --cand <rev> [--scenarios smoke|a,b] [--screen <ablation>] [--min-target-ms 0.5]
 *                            [--sessions 3] [--max-sessions 6] [--budget-min 35] [--no-pixels] [--allow-wide] [--label L]
 *   npx tsx tools/perf-ab.ts --aa --base <rev> [--scenarios ...] [--pool 20] [--budget-min 70]     build or extend the stored A/A floors
 *
 * --sessions is the START per arm (min 3); --max-sessions the cap (default 6). Scenarios default to the `smoke` set (2); more than 2 is refused unless
 * --allow-wide. The A/A floor is NEVER built inside a candidate run: a missing or stale one (older than 14 days) is `not-comparable`; --aa builds it.
 * Builds are cached per sha (tools/lib/build-cache.ts) and served by one static server (tools/lib/static-server.ts).
 *
 * LIVE: each session takes the live-stack lock and a fresh preflight (tools/lib/perf-preflight.ts runLive), logs in as the perf account and needs the
 * usual environment (CLAUDE.md live-stack section): an attached muted Edge (--attach), AC_DW_FILES_DIR and AC_DW_FILES_DIR_BROWSER in Windows spelling.
 * `--screen` may run perf-ablate as a child BEFORE any lock is taken (the child takes its own).
 *
 * Writes <runs-dir>/<label>/result.json (and aa.json for --aa), report.md and the pixel PNGs; default runs dir ~/perf-lab/runs.
 * Exit codes (perf-lab convention): 0 a result was written; 3 nothing comparable (every scenario not-comparable) or a refused pin / teleport; 10 preflight
 * skip; 2 preflight or unexpected error; 64 bad arguments; 75 another tool holds the account.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync, existsSync } from 'node:fs';
import { hostname, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ablationByName } from './lib/ablations.ts';
import { DEFAULT_BUILDS_DIR, ensureBuild, buildDirOf, resolveSha, type Exec } from './lib/build-cache.ts';
import { comparePngs } from './lib/perf-pixels.ts';
import { preflightPorts } from './perf-ablate.ts';
import { DEFAULT_FLOORS_DIR, DEFAULT_AA_POOL, buildEnvHash, dirFloorStore, machineFingerprint, realGpuNames, settingsHash, type FloorStore } from './lib/perf-floor.ts';
import {
  DEFAULT_AA_BUDGET_MIN, DEFAULT_BOOT_ITERS, DEFAULT_BUDGET_MIN, DEFAULT_MAX_SCENARIOS, DEFAULT_MAX_SESSIONS, DEFAULT_MIN_TARGET_MS, DEFAULT_SEED, FINAL_FLOOR_MULT,
  INTERIM_FLOOR_MULT, START_SESSIONS, RunStop, formatReport, pickLatestAblate, runAa, runAb,
  type AbConfig, type AbDeps, type AaStore, type ScreenDeps, type SessionRunner,
} from './lib/perf-ab-lib.ts';
import { defaultRun, idleOverrideProblem } from './lib/perf-preflight.ts';
import { NoEdgeError, NoFirefoxError, NoGpuError, cdpSystemInfo, parseCdpGpuInfo, parseNvidiaSmiIdentity, resolveGpus, type GpuSource, type GpuSourceDef } from './lib/machine-gpu.ts';
import { BrowserArgError, attachBidiFrom, browserFrom, firefoxScenarioProblem, type BrowserIdentity, type BrowserName } from './lib/perf-browser.ts';
import { FIREFOX_EXE_WIN } from './perf-firefox.ts';
import { MIN_SESSIONS_PER_ARM } from './lib/perf-stats.ts';
import { listScenarioNames, loadScenario, loadSet, readSets, type PerfScenario } from './lib/perf-scenario.ts';

export const EXIT_USAGE = 64;
export const DEFAULT_RUNS_DIR = join(homedir(), 'perf-lab', 'runs');
export const DEFAULT_PORT = 3290;
export const MIN_AA_POOL = DEFAULT_AA_POOL;

export interface AbOptions {
  aa: boolean;
  base: string;
  cand: string | null;
  scenarios: string[];
  startSessions: number;
  maxSessions: number;
  budgetMin: number;
  screen: string | null;
  minTargetMs: number;
  pool: number;
  noPixels: boolean;
  allowWide: boolean;
  label: string;
  runsDir: string;
  floorsDir: string;
  buildsDir: string;
  port: number;
  seed: number;
  json: boolean;
  /** `--browser` / AC_BROWSER (default edge). Firefox runs in the attached lab Firefox over BiDi (tools/lib/perf-session-firefox.ts) and its floors are keyed by Firefox's version. */
  browser: BrowserName;
}

export interface ScenarioSource { resolve(spec: string): string[]; known(): string[] }
export const defaultScenarioSource: ScenarioSource = {
  known: () => listScenarioNames(),
  resolve(spec) {
    const sets = readSets().sets;
    if (Object.prototype.hasOwnProperty.call(sets, spec)) return loadSet(spec);
    return spec.split(',').map((s) => s.trim()).filter(Boolean);
  },
};

const VALUE_FLAGS = ['base', 'cand', 'scenarios', 'sessions', 'max-sessions', 'budget-min', 'screen', 'min-target-ms', 'pool', 'label', 'runs-dir', 'floors-dir', 'builds-dir', 'port', 'seed', 'serve', 'browser'];
const BOOL_FLAGS = ['aa', 'no-pixels', 'allow-wide', 'json'];

/** Parse argv. Throws a one-line message on bad input (exit 64). Flags game-session reads itself (--attach, --attach-bidi, --gpu, --param) are skipped here; `--browser` is resolved with AC_BROWSER from `env`. */
export function parseArgs(argv: string[], src: ScenarioSource = defaultScenarioSource, now: () => Date = () => new Date(), env: NodeJS.ProcessEnv = process.env): AbOptions {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument '${a}'`);
    const key = a.slice(2);
    if (BOOL_FLAGS.includes(key)) { flags.set(key, true); continue; }
    if (key === 'gpu') continue;
    if (key === 'attach') { if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) i++; continue; }
    if (key === 'attach-bidi') { if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) i++; continue; }
    if (key === 'param') { i++; continue; }
    if (!VALUE_FLAGS.includes(key)) throw new Error(`unknown flag '${a}'`);
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
    i++;
    flags.set(key, v);
  }
  const str = (k: string): string | undefined => { const v = flags.get(k); return typeof v === 'string' ? v : undefined; };
  const int = (k: string, dflt: number, min: number): number => {
    const raw = str(k);
    if (raw === undefined) return dflt;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min) throw new Error(`--${k} must be an integer >= ${min}, got '${raw}'`);
    return n;
  };
  const num = (k: string, dflt: number, minExclusive: number): number => {
    const raw = str(k);
    if (raw === undefined) return dflt;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= minExclusive) throw new Error(`--${k} must be a number > ${minExclusive}, got '${raw}'`);
    return n;
  };
  let browser: BrowserName;
  try { browser = browserFrom(argv, env); attachBidiFrom(argv, env); } catch (e) { if (e instanceof BrowserArgError) throw new Error(e.message); throw e; }
  const aa = flags.get('aa') === true;
  const base = str('base');
  if (!base) throw new Error('--base <rev> is required');
  const cand = str('cand') ?? null;
  if (aa && cand) throw new Error('--aa measures base against itself: drop --cand');
  if (!aa && !cand) throw new Error('--cand <rev> is required (or --aa to build a floor)');
  if (str('serve') !== undefined && str('serve') !== 'build') throw new Error(`--serve ${str('serve')} is not implemented (only 'build': the plan's dev-server fallback is not built)`);
  const allowWide = flags.get('allow-wide') === true;
  const names = src.resolve(str('scenarios') ?? 'smoke');
  if (names.length === 0) throw new Error('--scenarios named no scenario');
  if (new Set(names).size !== names.length) throw new Error('--scenarios names a scenario twice');
  const known = new Set(src.known());
  for (const n of names) if (!known.has(n)) throw new Error(`unknown scenario '${n}' (known: ${[...known].join(', ')})`);
  if (names.length > DEFAULT_MAX_SCENARIOS && !allowWide) throw new Error(`${names.length} scenarios: at most ${DEFAULT_MAX_SCENARIOS} per candidate by default (lean ruling 2026-12-04); pass --allow-wide for more`);
  const startSessions = int('sessions', START_SESSIONS, MIN_SESSIONS_PER_ARM);
  const maxSessions = int('max-sessions', Math.max(DEFAULT_MAX_SESSIONS, startSessions), startSessions);
  const pool = int('pool', MIN_AA_POOL, MIN_AA_POOL);
  if (str('pool') !== undefined && !aa) throw new Error('--pool only applies to --aa');
  if (str('screen') !== undefined && aa) throw new Error('--screen only applies to a candidate run');
  const screen = str('screen') ?? null;
  if (screen) ablationByName(screen); // throws for an unknown name
  const label = str('label') ?? `${aa ? 'aa' : 'ab'}-${base.replace(/[^A-Za-z0-9]/g, '').slice(0, 9)}${cand ? '-' + cand.replace(/[^A-Za-z0-9]/g, '').slice(0, 9) : ''}-${now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(label)) throw new Error(`--label must be letters, digits, . _ - only, got '${label}'`);
  return {
    aa, base, cand, scenarios: names, startSessions, maxSessions,
    budgetMin: num('budget-min', aa ? DEFAULT_AA_BUDGET_MIN : DEFAULT_BUDGET_MIN, 0),
    screen, minTargetMs: num('min-target-ms', DEFAULT_MIN_TARGET_MS, 0), pool, noPixels: flags.get('no-pixels') === true, allowWide, label,
    runsDir: str('runs-dir') ? resolve(str('runs-dir')!) : DEFAULT_RUNS_DIR,
    floorsDir: str('floors-dir') ? resolve(str('floors-dir')!) : DEFAULT_FLOORS_DIR,
    buildsDir: str('builds-dir') ? resolve(str('builds-dir')!) : DEFAULT_BUILDS_DIR,
    port: int('port', DEFAULT_PORT, 1), seed: int('seed', DEFAULT_SEED, 0), json: flags.get('json') === true, browser,
  };
}

// -- live helpers ---------------------------------------------------------------------------------------------------------

const realExec: Exec = (cmd, args, o) => new Promise((resolveP, reject) => {
  const c = spawn(cmd, args, { cwd: o.cwd, env: { ...process.env, ...(o.env ?? {}) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  c.stdout.on('data', (d: Buffer) => { out += d.toString(); });
  c.stderr.on('data', (d: Buffer) => { out += d.toString(); });
  c.once('error', reject);
  c.once('close', (code) => resolveP({ code: code ?? 1, stdout: out }));
});

/** PowerShell query for the machine key: one `name|driverVersion` line per video controller, then the Edge product version on a line of its own after `EDGE=`. */
export const MACHINE_PS = [
  "Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name + '|' + $_.DriverVersion }",
  "$e = @([Environment]::GetFolderPath('ProgramFilesX86'), [Environment]::GetFolderPath('ProgramFiles')) | ForEach-Object { Join-Path $_ 'Microsoft\\Edge\\Application\\msedge.exe' } | Where-Object { Test-Path $_ } | Select-Object -First 1",
  "if ($e) { 'EDGE=' + (Get-Item $e).VersionInfo.ProductVersion }",
].join('; ');

/** `MACHINE_PS` plus the installed firefox.exe's ProductVersion on a line of its own after `FIREFOX=` (the Firefox lane's floor-key version: never a BiDi session before the lock). Only a Firefox run asks for it, so an Edge run's command is unchanged. */
export const MACHINE_PS_FIREFOX = `${MACHINE_PS}; $f = '${FIREFOX_EXE_WIN}'; if (Test-Path $f) { 'FIREFOX=' + (Get-Item $f).VersionInfo.ProductVersion }`;

/** `firefox` is present (a string or null) only when the answer carried a FIREFOX= line, so an Edge-shaped answer parses to exactly what it always did. */
export interface MachineQuery { gpus: string[]; drivers: string[]; edge: string | null; firefox?: string | null }

/** Parse MACHINE_PS output. Pure. Virtual and remote adapters (and their drivers) are dropped, so a remote-desktop session does not change the key. */
export function parseMachineQuery(out: string): MachineQuery {
  const gpus: string[] = [], drivers: string[] = [];
  let edge: string | null = null;
  let firefox: string | null | undefined;
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('EDGE=')) { edge = line.slice(5).trim() || null; continue; }
    if (line.startsWith('FIREFOX=')) { firefox = line.slice(8).trim() || null; continue; }
    const [name, driver] = line.split('|');
    if (realGpuNames([name]).length === 0) continue;
    gpus.push(name.trim());
    if (driver?.trim()) drivers.push(driver.trim());
  }
  return { gpus, drivers, edge, ...(firefox !== undefined ? { firefox } : {}) };
}

/** The attached Edge's debugging endpoint: `--attach [endpoint]`, else AC_ATTACH, else null (a bare --attach is game-session's default). */
export function attachEndpoint(argv: string[], env: NodeJS.ProcessEnv = process.env): string | null {
  const i = argv.indexOf('--attach');
  if (i > -1) return argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : 'http://localhost:9222';
  return env.AC_ATTACH || null;
}

/**
 * Host, the real GPU(s) with their driver versions, and the browser version (an Edge run: the attached Edge's own answer when --attach is given, else the installed msedge.exe;
 * a Firefox run: the installed firefox.exe's ProductVersion, never a BiDi session before the lock). The GPU comes from CIM first (the main PC's key stays
 * what it was), then, in an Edge run, the attached browser's CDP SystemInfo.getInfo, then nvidia-smi.exe; with none of them it throws NoGpuError instead of writing `unknown-gpu`
 * into a floor key (lib/machine-gpu.ts). A run with no browser version throws NoEdgeError (NoFirefoxError for Firefox): no version, no floor. `sources` replaces the live ones (a test passes fakes).
 *
 * `edge` is the Edge version, or null in a Firefox run (an Edge update must not change a Firefox floor key); `browser` is the identity the key was built from.
 */
export async function machineInfo(argv: string[], deps: { cim?: () => Promise<MachineQuery>; cdp?: (endpoint: string) => Promise<unknown>; smi?: () => Promise<string>; browserVersion?: (endpoint: string) => Promise<string | null>; browser?: BrowserName; env?: NodeJS.ProcessEnv; host?: string; log?: (line: string) => void } = {}): Promise<{ host: string; gpus: string[]; drivers: string[]; edge: string | null; browser: BrowserIdentity; fingerprint: string; gpuSource: GpuSource }> {
  const env = deps.env ?? process.env;
  const browserName = deps.browser ?? browserFrom(argv, env);
  const firefox = browserName === 'firefox';
  const cim = deps.cim ?? (async (): Promise<MachineQuery> => {
    const r = await defaultRun('powershell.exe', ['-NoProfile', '-Command', firefox ? MACHINE_PS_FIREFOX : MACHINE_PS], 20_000);
    return r.code === 0 ? parseMachineQuery(r.stdout) : { gpus: [], drivers: [], edge: null };
  });
  let q: MachineQuery = { gpus: [], drivers: [], edge: null };
  let cimNote: string | null = null;
  try { q = await cim(); } catch (e) { cimNote = (e as Error).message; /* the next sources are tried below */ }
  // A Firefox run has no Edge to ask: its attach is the lab Firefox over BiDi, which answers neither /json/version nor CDP.
  const endpoint = firefox ? null : attachEndpoint(argv, env);
  if (endpoint) {
    try {
      const v = deps.browserVersion
        ? await deps.browserVersion(endpoint)
        : ((await (await fetch(new URL('/json/version', endpoint), { signal: AbortSignal.timeout(3000) })).json()) as { Browser?: string }).Browser ?? null;
      if (v) q.edge = v;
    } catch { /* keep the installed version */ }
  }
  const cdp = deps.cdp ?? ((ep: string) => cdpSystemInfo(ep));
  const smi = deps.smi ?? (async (): Promise<string> => {
    const r = await defaultRun('nvidia-smi.exe', ['--query-gpu=name,driver_version', '--format=csv,noheader,nounits'], 20_000);
    if (r.code !== 0) throw new Error(`nvidia-smi.exe exited ${r.code}`);
    return r.stdout;
  });
  const sources: GpuSourceDef[] = [
    { name: 'cim', read: async () => { if (cimNote) throw new Error(cimNote); return { gpus: q.gpus, drivers: q.drivers }; } },
    { name: 'cdp', requireDrivers: true, read: async () => { if (!endpoint) throw new Error(firefox ? 'a Firefox run has no CDP browser to ask' : 'no attached browser (--attach / AC_ATTACH) to ask'); return parseCdpGpuInfo(await cdp(endpoint)); } },
    { name: 'nvidia-smi', requireDrivers: true, read: async () => parseNvidiaSmiIdentity(await smi()) },
  ];
  const gpu = await resolveGpus(sources, deps.log);
  const host = deps.host ?? hostname();
  if (firefox) {
    // The version is the INSTALLED firefox.exe's ProductVersion, read here before the lock. Asking the lab Firefox over BiDi would need a session, and between two sessions of a
    // run already holding the lock a second perf-ab's `session.new` could take the one session and make that run's next open exit 10. The first locked session instead
    // compares the lab Firefox's own `session.new` version with this one (major version, `sameFirefoxMajor`) and stops the run with exit 3 if they differ.
    const version = q.firefox ?? null;
    if (!version) throw new NoFirefoxError(`no Firefox version could be read for the floor key (the installed ${FIREFOX_EXE_WIN} gave none through powershell). A key with an unknown browser would not change on a browser update, so no floor is written`);
    deps.log?.(`browser version: Firefox ${version} (installed firefox.exe ProductVersion; the lab Firefox is checked against it in the first session)`);
    const browser: BrowserIdentity = { name: 'firefox', version };
    return { host, gpus: gpu.gpus, drivers: gpu.drivers, edge: null, browser, fingerprint: machineFingerprint({ host, gpus: gpu.gpus, drivers: gpu.drivers, browser: { name: 'firefox', version } }), gpuSource: gpu.source };
  }
  if (!q.edge) throw new NoEdgeError(`no browser version could be read for the floor key (the installed msedge.exe through powershell${endpoint ? ` and the attached browser at ${endpoint}` : ', and no attached browser (--attach / AC_ATTACH)'} gave none). A key with an unknown browser would not change on a browser update, so no floor is written`);
  const edge = q.edge;
  return { host, gpus: gpu.gpus, drivers: gpu.drivers, edge, browser: { name: 'edge', version: edge }, fingerprint: machineFingerprint({ host, gpus: gpu.gpus, drivers: gpu.drivers, edge }), gpuSource: gpu.source };
}

/**
 * The preflight's busy-port list for perf-ab: perf-ablate's `preflightPorts` (the default Vite and Edge ports minus the game server and the attached Edge the run
 * itself needs, which are started BEFORE the tool) minus the port of THIS run's own static server (started by the tool, so it is listening by design).
 */
export function liveOptsFor(argv: string[], serverUrl: string | null, env: NodeJS.ProcessEnv = process.env): { ports: number[]; recordFirefoxProcesses?: true } {
  const own = serverUrl ? Number(new URL(serverUrl).port) : null;
  // A Firefox run also records how many OTHER firefox.exe browsers are running (a fact, never a skip reason).
  return { ports: preflightPorts(argv, env).filter((p) => p !== own), ...(browserFrom(argv, env) === 'firefox' ? { recordFirefoxProcesses: true as const } : {}) };
}

/** Start the static server on `want`, or the next free port above it (a busy port is another session's server, never attached to). */
export async function startOnFreePort(want: number, root: string, tries = 20): Promise<import('./lib/static-server.ts').StaticServer> {
  const { startStaticServer } = await import('./lib/static-server.ts');
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try { return await startStaticServer(want + i, root); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
      last = e;
    }
  }
  throw new Error(`no free port from ${want} to ${want + tries - 1}: ${(last as Error).message}`);
}

/** `nice` is on any Linux/macOS; `ionice` only on Linux (util-linux). Windows has neither, so the builds run at normal priority there. */
export function buildPriority(platform: string = process.platform, exists: (p: string) => boolean = existsSync): { nice: boolean; ionice: boolean } {
  if (platform === 'win32') return { nice: false, ionice: false };
  return { nice: true, ionice: ['/usr/bin/ionice', '/bin/ionice'].some(exists) };
}

/**
 * The perf-ablate child of a screening: the command line, and an environment whose AC_BASE is perf-ab's OWN static server. Without it the child loads the
 * dev-server default (http://localhost:3000/) and dies with net::ERR_CONNECTION_REFUSED (the night of 2026-12-04: two consecutive screen failures stopped the
 * run). The page is the one the A/B sessions use, so its URL also carries `debug=1` (perf-ablate's `ablateGameUrl`). A caller's AC_URL still wins in both, as in
 * the sessions. `ports` is the busy-port list the SESSIONS use (liveOptsFor, from the caller's environment), passed as `--preflight-ports`: the child's own
 * AC_BASE is the static server, so it could not otherwise know the caller's stack port is the run's own.
 */
export function screenChild(scenario: string, ablation: string, slices: number, label: string, runsDir: string, passthrough: string[], serverUrl: string, ports: number[], env: NodeJS.ProcessEnv = process.env): { args: string[]; env: NodeJS.ProcessEnv } {
  return {
    args: ['tsx', join(resolve(import.meta.dirname, '.'), 'perf-ablate.ts'), '--scenario', scenario, '--ablate', ablation, '--slices', String(slices), '--label', label, '--runs-dir', runsDir, '--preflight-ports', ports.length ? ports.join(',') : 'none', ...passthrough],
    env: { ...env, AC_BASE: serverUrl },
  };
}

/** What the screening needs from the run: the candidate's build, the static server, and a way to run the child (all fakes in a test). */
export interface ScreenTarget {
  ensureBuild(): Promise<void>;
  /** Point the static server at the candidate's build. */
  setRoot(): void;
  serverUrl(): string;
  /** The busy-port list the sessions use (liveOptsFor over the caller's environment). */
  ports(): number[];
  /** Run the child to its end; its exit code. Default: `npx` with the given args and env, output inherited. */
  spawnChild?(args: string[], env: NodeJS.ProcessEnv): Promise<number>;
  /** The caller's environment (default process.env). */
  env?: NodeJS.ProcessEnv;
}

const spawnNpx = (args: string[], env: NodeJS.ProcessEnv): Promise<number> => new Promise<number>((resolveP) => { spawn('npx', args, { stdio: 'inherit', env }).once('close', (c) => resolveP(c ?? 1)); });

/**
 * The screening deps. `prepare` (called by runAb before its budget clock, and only when no fresh cached result exists) builds the candidate and serves it, so the
 * child has a page to load; with AC_URL set the child loads that URL and ignores the static server, so nothing is built.
 */
export function screenDeps(o: Pick<AbOptions, 'runsDir'>, passthrough: string[], log: (s: string) => void, target: ScreenTarget): ScreenDeps {
  const env = target.env ?? process.env;
  return {
    latest(scenario, ablation, maxAgeMs, now) {
      if (!existsSync(o.runsDir)) return null;
      const results: { file: string; json: unknown }[] = [];
      for (const d of readdirSync(o.runsDir)) {
        const f = join(o.runsDir, d, 'ablate.json');
        if (!existsSync(f)) continue;
        try { results.push({ file: f, json: JSON.parse(readFileSync(f, 'utf8')) }); } catch { /* unreadable: skipped */ }
      }
      return pickLatestAblate(results, scenario, ablation, maxAgeMs, now);
    },
    async prepare() {
      if (env.AC_URL) { log('[perf-ab] AC_URL is set: the screening child loads that URL, so the candidate is not built or served for it'); return; }
      await target.ensureBuild();
      target.setRoot();
    },
    async runAblate(scenario, ablation, slices) {
      const t0 = Date.now();
      const label = `screen-${scenario}-${ablation}-${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`;
      const child = screenChild(scenario, ablation, slices, label, o.runsDir, passthrough, target.serverUrl(), target.ports(), env);
      log(`[perf-ab] running: npx ${child.args.join(' ')} (AC_BASE=${child.env.AC_BASE})`);
      const code = await (target.spawnChild ?? spawnNpx)(child.args, child.env);
      return { exitCode: code, wallMs: Date.now() - t0 };
    },
  };
}

export function passthroughArgs(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--gpu') out.push('--gpu');
    else if (argv[i] === '--attach') { out.push('--attach'); if (argv[i + 1] && !argv[i + 1].startsWith('--')) out.push(argv[++i]); }
    else if (argv[i] === '--attach-bidi') { out.push('--attach-bidi'); if (argv[i + 1] && !argv[i + 1].startsWith('--')) out.push(argv[++i]); }
    else if (argv[i] === '--browser' && argv[i + 1]) { out.push('--browser', argv[++i]); }
    else if (argv[i] === '--param' && argv[i + 1]) { out.push('--param', argv[++i]); }
  }
  return out;
}

function aaStore(dir: string): AaStore {
  const base = dirFloorStore(dir);
  return {
    ...base,
    readPng(key, i) { const p = join(dir, `${key}.pix`, `${i}.png`); return existsSync(p) ? readFileSync(p) : null; },
    writePng(key, i, png) { mkdirSync(join(dir, `${key}.pix`), { recursive: true }); writeFileSync(join(dir, `${key}.pix`, `${i}.png`), png); },
  };
}

/**
 * The result.json body: the run's result plus the machine it ran on. An Edge run's file is exactly what it was before the Firefox lane (no `browser` key); a Firefox run adds
 * `browser: {name, version}` (its floor key is built from that identity, so the file names it).
 */
export function resultFile(result: object, m: { host: string; gpus: string[]; drivers: string[]; edge: string | null; fingerprint: string; browser: BrowserIdentity }): Record<string, unknown> {
  return { ...result, machine: { host: m.host, gpus: m.gpus, drivers: m.drivers, edge: m.edge, fingerprint: m.fingerprint }, ...(m.browser.name === 'edge' ? {} : { browser: m.browser }) };
}

/**
 * The Firefox lane has no CPU throttle: a scenario asking for one is refused (exit 64, one logged line) before any lock, build or login, never run unthrottled. Null when the
 * run may go on (an Edge run, or a Firefox run with no throttled scenario). `main` calls it right after the scenarios are loaded; tests/verify-perf-browser-flag.ts pins both the
 * function and that `main` returns its code.
 */
export function laneRefusal(o: Pick<AbOptions, 'browser'>, scenarios: ReadonlyArray<Pick<PerfScenario, 'name' | 'measure'>>, log: (s: string) => void): number | null {
  const problem = o.browser === 'firefox' ? firefoxScenarioProblem(scenarios) : null;
  if (!problem) return null;
  log(`[perf-ab] ${problem}`);
  return EXIT_USAGE;
}

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  let o: AbOptions;
  try { o = parseArgs(argv); } catch (e) { log(`[perf-ab] ${(e as Error).message}`); log('usage: perf-ab --base <rev> --cand <rev> [--scenarios smoke|a,b] [--screen <ablation>] [--sessions 3] [--max-sessions 6] [--budget-min 35] [--browser edge|firefox] [--attach-bidi ws://...] | --aa --base <rev> [--pool 20]'); return EXIT_USAGE; }
  const idleBad = idleOverrideProblem();
  if (idleBad) { log(`[perf-ab] ${idleBad}`); return EXIT_USAGE; }
  const repoRoot = resolve(import.meta.dirname, '..');
  const scenarios: PerfScenario[] = o.scenarios.map((n) => loadScenario(n));
  const refused = laneRefusal(o, scenarios, log);
  if (refused !== null) return refused;
  const dir = join(o.runsDir, o.label);
  let m: Awaited<ReturnType<typeof machineInfo>>;
  try { m = await machineInfo(argv, { log }); } catch (e) {
    if (e instanceof NoGpuError || e instanceof NoEdgeError) { log(`[perf-ab] ${e.message}`); return 2; }
    throw e;
  }
  log(`[perf-ab] machine ${m.fingerprint} (${m.host}; ${m.gpus.join(', ')}; driver ${m.drivers.join(', ') || '?'}; ${m.browser.name === 'firefox' ? `Firefox ${m.browser.version}` : `Edge ${m.edge}`}; GPU from ${m.gpuSource})`);
  let baseSha: string, candSha: string;
  try {
    baseSha = await resolveSha(o.base, { repoRoot, exec: realExec });
    candSha = o.cand ? await resolveSha(o.cand, { repoRoot, exec: realExec }) : baseSha;
  } catch (e) { log(`[perf-ab] ${(e as Error).message}`); return EXIT_USAGE; }

  // The static server starts BEFORE the procedure so that its origin is known when the floors are compared (a floor measured from another origin is not
  // comparable: the browser's caches are per origin). Its root is swapped to the session's build; until then it serves the (empty) builds directory.
  mkdirSync(o.buildsDir, { recursive: true });
  let server: import('./lib/static-server.ts').StaticServer;
  try { server = await startOnFreePort(o.port, o.buildsDir); } catch (e) { log(`[perf-ab] ${(e as Error).message}`); return 2; }
  const origin = new URL(server.url).origin;
  log(`[perf-ab] static server ${server.url} (origin ${origin})`);
  // Builds run after the screening (a run whose every scenario is screened out builds nothing) and before the first session, outside the live-stack lock: they take
  // only the per-sha build lock (build-cache), at low CPU and IO priority, and each session or screening child takes the live lock and a preflight itself.
  const prepare = async (): Promise<void> => {
    for (const rev of new Set([baseSha, candSha])) await ensureBuild(rev, { repoRoot, cacheDir: o.buildsDir, exec: realExec, log, lowPriority: buildPriority() });
  };
  // The screening child measures the CANDIDATE (the ablation hooks it flips, such as the doorway cull's, exist only in the candidate's build): build it if needed
  // and serve it, then the child's AC_BASE is this server (screenChild). The server's root is swapped again by each session.
  const screenTarget: ScreenTarget = {
    ensureBuild: async () => { await ensureBuild(candSha, { repoRoot, cacheDir: o.buildsDir, exec: realExec, log, lowPriority: buildPriority() }); },
    setRoot: () => server.setRoot(buildDirOf(candSha, o.buildsDir)),
    serverUrl: () => server.url,
    ports: () => liveOptsFor(argv, server.url).ports,
  };
  const { makeLiveSessionRunner } = await import('./lib/perf-ab-session.ts');
  const live = makeLiveSessionRunner({ buildDirOf: (sha) => buildDirOf(sha, o.buildsDir), setServerRoot: (d) => server.setRoot(d), serverUrl: () => server.url, log, live: () => liveOptsFor(argv, server.url), browser: o.browser, attachBidi: attachBidiFrom(argv) ?? undefined, ...(m.browser.name === 'firefox' && m.browser.version ? { expectFirefoxVersion: m.browser.version } : {}) });
  // Save the pixel captures next to the result as they arrive.
  const runSession: SessionRunner = async (req) => {
    const run = await live(req);
    for (const [name, d] of Object.entries(run.scenarios)) {
      if (!d.pixels) continue;
      mkdirSync(join(dir, 'png'), { recursive: true });
      writeFileSync(join(dir, 'png', `${req.side}-${req.index}-${name}.png`), d.pixels.png);
    }
    return run;
  };
  const common = { scenarios, runSession, machine: m.fingerprint, buildEnv: buildEnvHash(), origin, settingsHash, comparePixels: comparePngs, beforeSessions: prepare, now: () => new Date(), log };
  try {
    mkdirSync(dir, { recursive: true });
    if (o.aa) {
      const { result, exitCode } = await runAa({ base: baseSha, label: o.label, sessionsPerArm: o.startSessions, pool: o.pool, budgetMs: o.budgetMin * 60_000, noPixels: o.noPixels, seed: o.seed }, { ...common, floors: aaStore(o.floorsDir) });
      writeFileSync(join(dir, 'aa.json'), JSON.stringify(result, null, 2) + '\n');
      for (const [n, f] of Object.entries(result.floors)) console.log(`aa ${n}: ${f.sessions} pooled sessions, floor ${f.floor ? f.floor.value.toFixed(3) + ' ms (' + f.floor.pairs + ' pairs)' : 'not yet'}${f.dropped.length ? `, ${f.dropped.length} dropped session(s)` : ''}, key ${f.key}`);
      if (result.interrupted) console.error(`[perf-ab --aa] interrupted (exit ${exitCode}): ${result.interrupted.reason}`);
      return exitCode;
    }
    const cfg: AbConfig = {
      base: baseSha, cand: candSha, label: o.label, startSessions: o.startSessions, maxSessions: o.maxSessions, budgetMs: o.budgetMin * 60_000,
      screen: o.screen ?? undefined, minTargetMs: o.minTargetMs, noPixels: o.noPixels, seed: o.seed, bootIters: DEFAULT_BOOT_ITERS,
      interimMult: INTERIM_FLOOR_MULT, finalMult: FINAL_FLOOR_MULT,
    };
    const deps: AbDeps = { ...common, floors: dirFloorStore(o.floorsDir) as FloorStore, screen: o.screen ? screenDeps(o, passthroughArgs(argv), log, screenTarget) : undefined };
    const { result, exitCode } = await runAb(cfg, deps);
    writeFileSync(join(dir, 'result.json'), JSON.stringify(resultFile(result, m), null, 2) + '\n');
    const report = formatReport(result);
    writeFileSync(join(dir, 'report.md'), report.map((l) => (l.startsWith('perf-ab') ? `# ${l}` : l)).join('\n') + '\n');
    if (o.json) console.log(JSON.stringify(result, null, 2)); else for (const l of report) console.log(l);
    return exitCode;
  } catch (e) {
    if (e instanceof RunStop) { log(`[perf-ab] stopped: ${e.message}`); return e.exitCode; }
    throw e;
  } finally {
    await server.close();
  }
}

if (process.argv[1] && /perf-ab\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).then((c) => process.exit(c), (e: unknown) => { console.error(`[perf-ab] ${(e as Error).stack ?? String(e)}`); process.exit(2); });
}
