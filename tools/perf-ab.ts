/**
 * perf-ab - base sha against candidate sha on named scenarios, with the owner's LEAN defaults (2026-12-04). Plan:
 * docs/superpowers/specs/2026-12-03-perf-lab-plan.md section 4 (PR6) and section 7. Procedure and rules: tools/lib/perf-ab-lib.ts header.
 *
 *   npx tsx tools/perf-ab.ts --base <rev> --cand <rev> [--scenarios smoke|a,b] [--screen <ablation>] [--min-target-ms 0.5]
 *                            [--sessions 3] [--max-sessions 6] [--budget-min 35] [--no-pixels] [--allow-wide] [--label L]
 *   npx tsx tools/perf-ab.ts --aa --base <rev> [--scenarios ...] [--pool 20] [--budget-min 70]     build or extend the stored A/A floors
 *
 * --browser edge|chrome (default edge) says which lab browser the run is on, for the floor key only: a Chrome key is `Chrome/<version>` and can never equal an Edge key. With --attach the
 * attached browser's own /json/version answer must agree with the flag (a mismatch is exit 2, never a silent pick); without it the installed chrome.exe's version is read.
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
import { BrowserMismatchError, NoEdgeError, NoGpuError, cdpSystemInfo, parseCdpGpuInfo, parseNvidiaSmiIdentity, resolveGpus, type GpuSource, type GpuSourceDef } from './lib/machine-gpu.ts';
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

const VALUE_FLAGS = ['base', 'cand', 'scenarios', 'sessions', 'max-sessions', 'budget-min', 'screen', 'min-target-ms', 'pool', 'label', 'runs-dir', 'floors-dir', 'builds-dir', 'port', 'seed', 'serve'];
const BOOL_FLAGS = ['aa', 'no-pixels', 'allow-wide', 'json'];

/** Parse argv. Throws a one-line message on bad input (exit 64). Flags game-session reads itself (--attach, --gpu, --param) are skipped here. */
export function parseArgs(argv: string[], src: ScenarioSource = defaultScenarioSource, now: () => Date = () => new Date()): AbOptions {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument '${a}'`);
    const key = a.slice(2);
    if (BOOL_FLAGS.includes(key)) { flags.set(key, true); continue; }
    if (key === 'gpu') continue;
    if (key === 'browser') { browserFlag(['--browser', argv[i + 1] ?? '']); i++; continue; }
    if (key === 'attach') { if (argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) i++; continue; }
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
    port: int('port', DEFAULT_PORT, 1), seed: int('seed', DEFAULT_SEED, 0), json: flags.get('json') === true,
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

/** The same query for Google Chrome: the installed chrome.exe's product version on the `EDGE=` line (the line's name is the parser's, not a claim about the browser; machineInfo prefixes it `Chrome/`). */
export const MACHINE_PS_CHROME = [
  "Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name + '|' + $_.DriverVersion }",
  "$e = @([Environment]::GetFolderPath('ProgramFiles'), [Environment]::GetFolderPath('ProgramFilesX86')) | ForEach-Object { Join-Path $_ 'Google\\Chrome\\Application\\chrome.exe' } | Where-Object { Test-Path $_ } | Select-Object -First 1",
  "if ($e) { 'EDGE=' + (Get-Item $e).VersionInfo.ProductVersion }",
].join('; ');

export type LabBrowser = 'edge' | 'chrome';
/** The lab browser a run is for: `--browser edge|chrome` (default edge). Throws on anything else. */
export function browserFlag(argv: string[]): LabBrowser {
  const i = argv.indexOf('--browser');
  if (i < 0) return 'edge';
  const v = argv[i + 1];
  if (v !== 'edge' && v !== 'chrome') throw new Error(`--browser must be edge or chrome, got ${JSON.stringify(v ?? null)}`);
  return v;
}
const CHROME_VERSION_RE = /^(?:Headless)?Chrome\/(.+)$/;
/**
 * The key's browser string for a run. Edge: exactly what it always was (the attached browser's own string, or the installed msedge.exe's bare version), so Edge floors stay valid.
 * Chrome: always `Chrome/<version>` (a bare version number could equal an Edge one; `Chrome/` can never equal Edge's `Edg/...` or bare number). An attached Chrome answers
 * `Chrome/<v>` (or `HeadlessChrome/<v>`, normalised); an installed-file fallback is prefixed. A flag that disagrees with the attached browser is a BrowserMismatchError, never a silent pick.
 */
export function browserKeyString(browser: LabBrowser, version: string, attached: boolean): string {
  const isChrome = CHROME_VERSION_RE.test(version);
  if (browser === 'edge') {
    if (attached && isChrome) throw new BrowserMismatchError(`--browser edge (the default), but the attached browser says ${JSON.stringify(version)}: pass --browser chrome, or attach the Edge`);
    return version;
  }
  const m = CHROME_VERSION_RE.exec(version);
  if (attached) {
    if (!m) throw new BrowserMismatchError(`--browser chrome, but the attached browser says ${JSON.stringify(version)}, not Chrome: attach a Chrome (perf-edge --browser chrome), or drop the flag for Edge`);
    return `Chrome/${m[1]}`;
  }
  return m ? `Chrome/${m[1]}` : `Chrome/${version}`;
}

export interface MachineQuery { gpus: string[]; drivers: string[]; edge: string | null }

/** Parse MACHINE_PS output. Pure. Virtual and remote adapters (and their drivers) are dropped, so a remote-desktop session does not change the key. */
export function parseMachineQuery(out: string): MachineQuery {
  const gpus: string[] = [], drivers: string[] = [];
  let edge: string | null = null;
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('EDGE=')) { edge = line.slice(5).trim() || null; continue; }
    const [name, driver] = line.split('|');
    if (realGpuNames([name]).length === 0) continue;
    gpus.push(name.trim());
    if (driver?.trim()) drivers.push(driver.trim());
  }
  return { gpus, drivers, edge };
}

/** The attached Edge's debugging endpoint: `--attach [endpoint]`, else AC_ATTACH, else null (a bare --attach is game-session's default). */
export function attachEndpoint(argv: string[], env: NodeJS.ProcessEnv = process.env): string | null {
  const i = argv.indexOf('--attach');
  if (i > -1) return argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : 'http://localhost:9222';
  return env.AC_ATTACH || null;
}

/**
 * Host, the real GPU(s) with their driver versions, and the Edge version (the attached browser's own answer when --attach is given, else the installed msedge.exe).
 * The GPU comes from CIM first (the main PC's key stays what it was), then the attached browser's CDP SystemInfo.getInfo, then nvidia-smi.exe; with none of them
 * it throws NoGpuError instead of writing `unknown-gpu` into a floor key (lib/machine-gpu.ts). `sources` replaces the live ones (a test passes fakes).
 */
export async function machineInfo(argv: string[], deps: { browser?: LabBrowser; cim?: () => Promise<MachineQuery>; cdp?: (endpoint: string) => Promise<unknown>; smi?: () => Promise<string>; browserVersion?: (endpoint: string) => Promise<string | null>; host?: string; log?: (line: string) => void } = {}): Promise<{ host: string; gpus: string[]; drivers: string[]; edge: string; fingerprint: string; gpuSource: GpuSource }> {
  const browser = deps.browser ?? browserFlag(argv);
  const cim = deps.cim ?? (async (): Promise<MachineQuery> => {
    const r = await defaultRun('powershell.exe', ['-NoProfile', '-Command', browser === 'chrome' ? MACHINE_PS_CHROME : MACHINE_PS], 20_000);
    return r.code === 0 ? parseMachineQuery(r.stdout) : { gpus: [], drivers: [], edge: null };
  });
  let q: MachineQuery = { gpus: [], drivers: [], edge: null };
  let cimNote: string | null = null;
  try { q = await cim(); } catch (e) { cimNote = (e as Error).message; /* the next sources are tried below */ }
  const endpoint = attachEndpoint(argv);
  let attachedUsed = false;
  if (endpoint) {
    try {
      const v = deps.browserVersion
        ? await deps.browserVersion(endpoint)
        : ((await (await fetch(new URL('/json/version', endpoint), { signal: AbortSignal.timeout(3000) })).json()) as { Browser?: string }).Browser ?? null;
      if (v) { q.edge = browserKeyString(browser, v, true); attachedUsed = true; }
    } catch (e) { if (e instanceof BrowserMismatchError) throw e; /* keep the installed version */ }
  }
  const cdp = deps.cdp ?? ((ep: string) => cdpSystemInfo(ep));
  const smi = deps.smi ?? (async (): Promise<string> => {
    const r = await defaultRun('nvidia-smi.exe', ['--query-gpu=name,driver_version', '--format=csv,noheader,nounits'], 20_000);
    if (r.code !== 0) throw new Error(`nvidia-smi.exe exited ${r.code}`);
    return r.stdout;
  });
  const sources: GpuSourceDef[] = [
    { name: 'cim', read: async () => { if (cimNote) throw new Error(cimNote); return { gpus: q.gpus, drivers: q.drivers }; } },
    { name: 'cdp', requireDrivers: true, read: async () => { if (!endpoint) throw new Error('no attached browser (--attach / AC_ATTACH) to ask'); return parseCdpGpuInfo(await cdp(endpoint)); } },
    { name: 'nvidia-smi', requireDrivers: true, read: async () => parseNvidiaSmiIdentity(await smi()) },
  ];
  const gpu = await resolveGpus(sources, deps.log);
  const host = deps.host ?? hostname();
  if (!q.edge) throw new NoEdgeError(`no browser version could be read for the floor key (the installed ${browser === 'chrome' ? 'chrome.exe' : 'msedge.exe'} through powershell${endpoint ? ` and the attached browser at ${endpoint}` : ', and no attached browser (--attach / AC_ATTACH)'} gave none). A key with an unknown browser would not change on a browser update, so no floor is written`);
  const edge = browser === 'chrome' && !attachedUsed ? browserKeyString('chrome', q.edge, false) : q.edge;
  return { host, gpus: gpu.gpus, drivers: gpu.drivers, edge, fingerprint: machineFingerprint({ host, gpus: gpu.gpus, drivers: gpu.drivers, edge }), gpuSource: gpu.source };
}

/**
 * The preflight's busy-port list for perf-ab: perf-ablate's `preflightPorts` (the default Vite and Edge ports minus the game server and the attached Edge the run
 * itself needs, which are started BEFORE the tool) minus the port of THIS run's own static server (started by the tool, so it is listening by design).
 */
export function liveOptsFor(argv: string[], serverUrl: string | null, env: NodeJS.ProcessEnv = process.env): { ports: number[] } {
  const own = serverUrl ? Number(new URL(serverUrl).port) : null;
  return { ports: preflightPorts(argv, env).filter((p) => p !== own) };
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

function passthroughArgs(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--gpu') out.push('--gpu');
    else if (argv[i] === '--attach') { out.push('--attach'); if (argv[i + 1] && !argv[i + 1].startsWith('--')) out.push(argv[++i]); }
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

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  let o: AbOptions;
  try { o = parseArgs(argv); } catch (e) { log(`[perf-ab] ${(e as Error).message}`); log('usage: perf-ab --base <rev> --cand <rev> [--scenarios smoke|a,b] [--screen <ablation>] [--sessions 3] [--max-sessions 6] [--budget-min 35] | --aa --base <rev> [--pool 20]'); return EXIT_USAGE; }
  const idleBad = idleOverrideProblem();
  if (idleBad) { log(`[perf-ab] ${idleBad}`); return EXIT_USAGE; }
  const repoRoot = resolve(import.meta.dirname, '..');
  const scenarios: PerfScenario[] = o.scenarios.map((n) => loadScenario(n));
  const dir = join(o.runsDir, o.label);
  let m: Awaited<ReturnType<typeof machineInfo>>;
  try { m = await machineInfo(argv, { log }); } catch (e) {
    if (e instanceof NoGpuError || e instanceof NoEdgeError || e instanceof BrowserMismatchError) { log(`[perf-ab] ${e.message}`); return 2; }
    throw e;
  }
  log(`[perf-ab] machine ${m.fingerprint} (${m.host}; ${m.gpus.join(', ')}; driver ${m.drivers.join(', ') || '?'}; ${browserFlag(argv) === 'chrome' ? 'Chrome' : 'Edge'} ${m.edge}; GPU from ${m.gpuSource})`);
  if (browserFlag(argv) === 'chrome' && !attachEndpoint(argv)) log("[perf-ab] WARNING: --browser chrome without --attach: the key is labelled Chrome but the sessions run in Playwright's Chromium, not in the installed Chrome");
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
  const live = makeLiveSessionRunner({ buildDirOf: (sha) => buildDirOf(sha, o.buildsDir), setServerRoot: (d) => server.setRoot(d), serverUrl: () => server.url, log, live: () => liveOptsFor(argv, server.url) });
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
    writeFileSync(join(dir, 'result.json'), JSON.stringify({ ...result, machine: { host: m.host, gpus: m.gpus, drivers: m.drivers, edge: m.edge, fingerprint: m.fingerprint } }, null, 2) + '\n');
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
