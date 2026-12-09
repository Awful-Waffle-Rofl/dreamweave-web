/**
 * perf-edge - start the headless Windows Edge the perf lab attaches to, on the real GPU, from WSL; wait for its CDP endpoint; print its PID.
 *
 *   npx tsx tools/perf-edge.ts --machine main|alt [--browser edge|chrome] [--port 9345] [--profile dw-perf] [--profile-root <Windows dir>] [--edge-exe|--browser-exe <WSL path>]
 *                              [--window-size 1280,800] [--wait-s N] [--dry-run] [--json]
 *   npx tsx tools/perf-edge.ts stop [--port 9345] [--profile dw-perf]
 *
 * Until now the launch command lived only in per-night shell scripts (~/perf-lab/queue-*); this is the same command, in the repo, tested. The flags are the
 * lab's: headless=new, the real GPU through ANGLE/D3D11 (--ignore-gpu-blocklist --use-angle=d3d11), muted (--mute-audio: owner rule, an automated browser never
 * plays sound), a debugging port, a throwaway profile, a 1280x800 window and the touch-less pointer settings the client's UI tiers expect.
 *
 * The machine picks the waiting default, not the flags: the alt PC's cold CDP start is slow (a standard user in Windows session 0), so it waits longer (180 s against 60 s).
 * The Edge path is the same on both (C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe, `/mnt/c/Program Files (x86)/...` from WSL).
 *
 * --browser chrome starts Google Chrome instead (default: edge): C:\Program Files\Google\Chrome\Application\chrome.exe, `/mnt/c/Program Files/Google/...` from WSL. Both are Chromium, so every
 * flag below applies to both unchanged (none of them is Edge-only). The launch record then carries `browser: "chrome"` (an Edge record has no such field, as before), and `stop` proves a
 * Chrome the same way: the CDP command line must name chrome.exe, and an Edge command line is refused for a Chrome record (a Chrome command line for an Edge record too). The tool and its
 * file name keep the `perf-edge` name; below, "Edge" means the lab browser, whichever one it is.
 *
 * stdout, for a caller to capture (progress goes to stderr): `PID=<Windows browser pid>`, or one JSON line with --json.
 * STOP it with `stop --port <port> [--profile <name>]`, which sends the CDP command Browser.close and waits for the port to go quiet; then, only if it is still up, it ends the
 * browser PID that port reported (taskkill /F without /T, then Stop-Process). It stops ONLY an Edge it can prove this tool started: `start` writes a launch record
 * (~/perf-lab/edge/<port>.json: browser pid, port, profile path), and `stop` requires the Edge on the port to match it (the record's pid, and a command line, read through
 * CDP SystemInfo.getInfo, with `--remote-debugging-port=<port>` and `--user-data-dir=` the recorded profile). Anything else is exit 10 and nothing is closed or killed: two
 * lab sessions on one port, or an Edge somebody else started there, must not be ended by a stop meant for another. Killing the WSL launcher does NOT stop the Edge (measured 2026-12-07: the port kept answering), and a process listing by
 * profile (CIM) is denied to the alt PC's standard user.
 * It never attaches to an Edge it did not start: a port that already answers is exit 10 (the exit-code convention of the perf-lab tools: a skip).
 *
 * Exit: 0 up (or stopped); 3 the browser did not answer CDP in time (an Edge may still be starting: `stop --port` it) or did not stop; 10 the port already answers;
 * 64 bad arguments; 2 could not start.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { cdpCall } from './lib/machine-gpu.ts';

export type EdgeMachine = 'main' | 'alt';
export const EDGE_EXE_WSL = '/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
export const CHROME_EXE_WSL = '/mnt/c/Program Files/Google/Chrome/Application/chrome.exe';
export type LabBrowser = 'edge' | 'chrome';
export const DEFAULT_EDGE_PORT = 9345;
export const DEFAULT_EDGE_PROFILE = 'dw-perf';
export const DEFAULT_WINDOW = '1280,800';
/** Where `start` leaves its launch record for each port (the lab's own folder, outside git). */
export const EDGE_RECORD_DIR = join(homedir(), 'perf-lab', 'edge');
export const EXIT_UP = 0, EXIT_NO_CDP = 3, EXIT_PORT_BUSY = 10, EXIT_USAGE = 64, EXIT_START_FAILED = 2;

/** How long each machine waits for CDP to answer, seconds: the alt PC's cold start is slow. */
export const MACHINE_WAIT_S: Record<EdgeMachine, number> = { main: 60, alt: 180 };

export interface EdgeOptions {
  machine: EdgeMachine;
  port: number;
  profile: string;
  profileRoot: string | null;
  /** The browser to start; `edgeExe` is its executable (the chrome.exe default when --browser chrome). */
  browser: LabBrowser;
  edgeExe: string;
  window: string;
  waitS: number;
  dryRun: boolean;
  json: boolean;
}

/** Parse argv. Throws a usage message on anything unknown or out of range (an unknown flag must not silently launch something else). */
export function parseEdgeArgs(argv: readonly string[]): EdgeOptions {
  const vals = new Map<string, string>();
  const flags = new Set<string>();
  const WITH_VALUE = new Set(['machine', 'port', 'profile', 'profile-root', 'edge-exe', 'browser-exe', 'browser', 'window-size', 'wait-s']);
  const BARE = new Set(['dry-run', 'json']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) throw new Error(`unexpected argument ${JSON.stringify(a)}`);
    const k = a.slice(2);
    if (BARE.has(k)) { flags.add(k); continue; }
    if (!WITH_VALUE.has(k)) throw new Error(`unknown option ${a}`);
    const v = argv[++i];
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
    vals.set(k, v);
  }
  const browser = vals.get('browser') ?? 'edge';
  if (browser !== 'edge' && browser !== 'chrome') throw new Error(`--browser must be edge or chrome, got ${JSON.stringify(browser)}`);
  if (vals.has('edge-exe') && vals.has('browser-exe')) throw new Error('--edge-exe and --browser-exe are the same option: give one');
  const machine = vals.get('machine');
  if (machine !== 'main' && machine !== 'alt') throw new Error('--machine main|alt is required (the machine is never guessed)');
  const int = (k: string, dflt: number, lo: number, hi: number): number => {
    const raw = vals.get(k);
    if (raw === undefined) return dflt;
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || n < lo || n > hi) throw new Error(`--${k} must be an integer from ${lo} to ${hi}, got ${JSON.stringify(raw)}`);
    return n;
  };
  const profile = vals.get('profile') ?? DEFAULT_EDGE_PROFILE;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(profile)) throw new Error(`--profile must be letters, digits, . _ - only, got ${JSON.stringify(profile)}`);
  const window = vals.get('window-size') ?? DEFAULT_WINDOW;
  if (!/^\d{3,5},\d{3,5}$/.test(window)) throw new Error(`--window-size must be W,H, got ${JSON.stringify(window)}`);
  const root = vals.get('profile-root') ?? null;
  if (root !== null && !/^[A-Za-z]:\\/.test(root)) throw new Error(`--profile-root must be a Windows path such as C:\\Users\\me\\AppData\\Local\\Temp, got ${JSON.stringify(root)}`);
  return {
    machine, port: int('port', DEFAULT_EDGE_PORT, 1024, 65535), profile, profileRoot: root, browser, edgeExe: vals.get('edge-exe') ?? vals.get('browser-exe') ?? (browser === 'chrome' ? CHROME_EXE_WSL : EDGE_EXE_WSL), window,
    waitS: int('wait-s', MACHINE_WAIT_S[machine], 1, 900),
    dryRun: flags.has('dry-run'), json: flags.has('json'),
  };
}

/** The Windows path of the throwaway profile: `<root>\<name>` (root without a trailing backslash). */
export function profileWinPath(root: string, name: string): string { return `${root.replace(/\\+$/, '')}\\${name}`; }

/** The flags the lab's browser is started with (Edge or Chrome: all Chromium flags, none Edge-only) (the command line in the night scripts, 2026-12-04..08). `profileWin` is the Windows path of the profile. */
export function edgeArgs(o: Pick<EdgeOptions, 'port' | 'window'>, profileWin: string): string[] {
  return [
    '--headless=new', '--ignore-gpu-blocklist', '--use-angle=d3d11', '--mute-audio',
    `--remote-debugging-port=${o.port}`, `--user-data-dir=${profileWin}`, `--window-size=${o.window}`,
    '--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2',
  ];
}

/** The name messages use for the browser. */
export function browserLabel(b: LabBrowser): string { return b === 'chrome' ? 'Chrome' : 'Edge'; }
function aOrAn(label: string, cap = false): string { const w = label === 'Edge' ? 'an' : 'a'; return cap ? w[0]!.toUpperCase() + w.slice(1) : w; }
/** The record field for a browser: nothing for edge, so an Edge record stays byte-for-byte what it was. */
function recBrowser(b: LabBrowser): { browser?: LabBrowser } { return b === 'chrome' ? { browser: 'chrome' } : {}; }
/** The launcher's executable name for messages: msedge.exe for Edge (as before), the file name of the exe for Chrome. */
function exeName(exe: string, b: LabBrowser): string { return b === 'chrome' ? (exe.split(/[\\/]/).pop() || 'chrome.exe') : 'msedge.exe'; }
/** Which browser a command line starts, by its executable (the first token, quoted or not); null when it names neither. Pure. */
export function commandLineBrowser(commandLine: string): LabBrowser | null {
  const m = /^\s*(?:"([^"]*)"|(\S+))/.exec(commandLine);
  const exe = (m ? (m[1] ?? m[2] ?? '') : '').split(/[\\/]/).pop()!.toLowerCase();
  return exe === 'chrome.exe' ? 'chrome' : exe === 'msedge.exe' ? 'edge' : null;
}

/** The browser process id out of a CDP `SystemInfo.getProcessInfo` reply (its `type: "browser"` entry). Throws when the reply has none. */
export function browserPidFrom(reply: unknown): number {
  const infos = ((reply as { result?: { processInfo?: unknown } } | null)?.result?.processInfo ?? null) as Array<{ type?: unknown; id?: unknown }> | null;
  const b = Array.isArray(infos) ? infos.find((p) => p.type === 'browser') : undefined;
  if (!b || typeof b.id !== 'number' || !Number.isInteger(b.id) || b.id < 1) throw new Error('SystemInfo.getProcessInfo: no browser process in the reply');
  return b.id;
}

/** Everything that touches the machine, so the flow is testable with fakes. */
export interface EdgeDeps {
  /** Start the launcher (detached, output dropped); resolves with a handle whose pid is the WSL pid. */
  launch(exe: string, args: string[]): { pid: number | undefined; kill(): void; exited(): boolean };
  /** True when something already answers CDP at the endpoint (a hung answer counts as no). */
  answers(endpoint: string): Promise<boolean>;
  /** The browser pid through CDP. */
  browserPid(endpoint: string): Promise<number>;
  /** The browser's own command line through CDP (SystemInfo.getInfo `commandLine`; Browser.getBrowserCommandLine needs --enable-automation, which the lab's Edge does not carry). */
  commandLine(endpoint: string): Promise<string>;
  /** The launch record for a port (written by `start`), or null. */
  readRecord(port: number): EdgeRecord | null;
  writeRecord(rec: EdgeRecord): void;
  removeRecord(port: number): void;
  /** CDP Browser.close (the graceful stop). */
  closeBrowser(endpoint: string): Promise<void>;
  /** End a Windows process tree by pid (taskkill.exe, then powershell Stop-Process): the fallback when Browser.close did not stop it. */
  killWindowsPid(pid: number): void;
  /** The profile root when the caller gave none (the Windows TEMP of the user running this). */
  defaultProfileRoot(): string | null;
  exeExists(path: string): boolean;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

/** What `start` records so that `stop` can prove it is stopping the Edge this tool started. */
export interface EdgeRecord { /** Absent means edge (records written before --browser, and every Edge record still). */ browser?: LabBrowser; /** The browser pid; null until CDP has answered (a launch that never answered can still be stopped by its port and profile). */ pid: number | null; port: number; profileWin: string; launcherPid: number | null; startedAt: string }

export interface EdgeResult { code: number; pid?: number; launcherPid?: number; endpoint?: string; profileWin?: string; attempts?: number; message?: string }

/** The launch flow: refuse a busy port, start Edge, poll CDP for up to `waitS`, read the browser pid. */
export async function startEdge(o: EdgeOptions, d: EdgeDeps): Promise<EdgeResult> {
  const endpoint = `http://127.0.0.1:${o.port}`;
  const label = browserLabel(o.browser);
  const root = o.profileRoot ?? d.defaultProfileRoot();
  if (!root) return { code: EXIT_START_FAILED, message: 'cannot find the Windows TEMP folder for the profile (cmd.exe unavailable): pass --profile-root <Windows dir>' };
  const profileWin = profileWinPath(root, o.profile);
  const args = edgeArgs(o, profileWin);
  if (o.dryRun) return { code: EXIT_UP, endpoint, profileWin, message: `DRY RUN: ${o.edgeExe} ${args.join(' ')}` };
  if (!d.exeExists(o.edgeExe)) return { code: EXIT_START_FAILED, message: `${label} not found at ${o.edgeExe} (pass --edge-exe)` };
  if (await d.answers(endpoint)) return { code: EXIT_PORT_BUSY, message: `port ${o.port} already answers CDP: not attaching to ${aOrAn(label)} ${label} this tool did not start (pick another --port, or \`stop --port ${o.port}\` that one)` };
  const child = d.launch(o.edgeExe, args);
  d.writeRecord({ ...recBrowser(o.browser), pid: null, port: o.port, profileWin, launcherPid: child.pid ?? null, startedAt: new Date().toISOString() });
  d.log(`perf-edge: launcher pid ${child.pid ?? '?'}, waiting up to ${o.waitS} s for ${endpoint}`);
  let up = false;
  for (let waited = 0; ; waited += 2) {
    if (await d.answers(endpoint)) { up = true; break; }
    // A launcher that is gone with no answer is dead: msedge.exe hands over to a running instance of the same profile and exits, and that instance has its own port.
    if (child.exited()) { d.removeRecord(o.port); return { code: EXIT_NO_CDP, message: `the ${exeName(o.edgeExe, o.browser)} launcher exited before ${endpoint} answered (is another ${label} using profile ${profileWin}?)` }; }
    if (waited >= o.waitS) break;
    await d.sleep(2000);
  }
  if (!up) return { code: EXIT_NO_CDP, message: `${label} did not answer CDP on ${endpoint} within ${o.waitS} s (cold starts can be slow: raise --wait-s). ${aOrAn(label, true)} ${label} may still be starting: \`stop --port ${o.port} --profile ${o.profile}\` ends it once it answers (the launch record is kept)` };
  try {
    const pid = await d.browserPid(endpoint);
    d.writeRecord({ ...recBrowser(o.browser), pid, port: o.port, profileWin, launcherPid: child.pid ?? null, startedAt: new Date().toISOString() });
    return { code: EXIT_UP, pid, launcherPid: child.pid, endpoint, profileWin };
  } catch (e) {
    return { code: EXIT_NO_CDP, message: `${label} answered but its process id could not be read: ${(e as Error).message}. \`stop --port ${o.port} --profile ${o.profile}\` ends it` };
  }
}

/** Why `commandLine` is not the browser (Edge by default) this tool started on `port` with profile folder `profileWin`, or null when it is. Pure. */
export function commandLineMismatch(commandLine: string, port: number, profileWin: string, browser: LabBrowser = 'edge'): string | null {
  const started = commandLineBrowser(commandLine);
  if (browser === 'chrome' ? started !== 'chrome' : started === 'chrome') return `its command line starts ${started === null ? 'neither Chrome nor Edge' : browserLabel(started)}, the launch record is for ${browserLabel(browser)}`;
  if (!new RegExp(`(^|\\s)--remote-debugging-port=${port}(\\s|$)`).test(commandLine)) return `its command line has no --remote-debugging-port=${port}`;
  const m = /(?:^|\s)--user-data-dir=(?:"([^"]*)"|(\S+))/.exec(commandLine);
  const dir = m ? (m[1] ?? m[2] ?? '') : '';
  if (dir.replace(/\\+$/, '').toLowerCase() !== profileWin.replace(/\\+$/, '').toLowerCase()) return `its --user-data-dir is ${JSON.stringify(dir)}, not ${JSON.stringify(profileWin)}`;
  return null;
}

/**
 * Stop the Edge on `port` ONLY when it is provably the one this tool started: a launch record for the port, the browser pid CDP reports equal to the record's, and a command
 * line with the recorded port and profile. Then CDP Browser.close, wait for the port to go quiet, and only if it is still up end that browser pid (no /T: the browser's children
 * go with it). A mismatch is exit 10 with nothing closed or killed.
 */
export async function stopEdge(port: number, profile: string, d: EdgeDeps): Promise<EdgeResult> {
  const endpoint = `http://127.0.0.1:${port}`;
  let label = 'Edge';
  const refuse = (why: string): EdgeResult => ({ code: EXIT_PORT_BUSY, message: `the ${label} on port ${port} is not provably the one perf-edge started (${why}): nothing was closed or killed` });
  if (!(await d.answers(endpoint))) { d.removeRecord(port); return { code: EXIT_UP, endpoint, message: `nothing answers CDP on port ${port}: already stopped` }; }
  const rec = d.readRecord(port);
  if (!rec) return refuse('no launch record for this port');
  if (rec.browser === 'chrome') label = 'Chrome';
  if (rec.port !== port) return refuse(`the launch record is for port ${rec.port}`);
  if (!rec.profileWin.toLowerCase().endsWith(`\\${profile}`.toLowerCase())) return refuse(`the launch record's profile ${rec.profileWin} is not ${profile}`);
  let pid: number;
  let cl: string;
  try { pid = await d.browserPid(endpoint); cl = await d.commandLine(endpoint); } catch (e) { return refuse(`its pid or command line could not be read: ${(e as Error).message}`); }
  if (rec.pid !== null && pid !== rec.pid) return refuse(`its browser pid is ${pid}, the launch record says ${rec.pid}`);
  const bad = commandLineMismatch(cl, port, rec.profileWin, rec.browser === 'chrome' ? 'chrome' : 'edge');
  if (bad) return refuse(bad);
  try { await d.closeBrowser(endpoint); } catch (e) { d.log(`perf-edge: Browser.close: ${(e as Error).message}`); }
  for (let i = 0; i < 8; i++) { await d.sleep(1000); if (!(await d.answers(endpoint))) { d.removeRecord(port); return { code: EXIT_UP, endpoint, pid, message: `stopped (Browser.close)` }; } }
  d.log(`perf-edge: port ${port} still answers after Browser.close; ending verified browser pid ${pid}`);
  d.killWindowsPid(pid);
  for (let i = 0; i < 8; i++) { await d.sleep(1000); if (!(await d.answers(endpoint))) { d.removeRecord(port); return { code: EXIT_UP, endpoint, pid, message: `stopped (pid ${pid} ended)` }; } }
  return { code: EXIT_NO_CDP, message: `port ${port} still answers CDP after Browser.close and ending pid ${pid}` };
}

/** taskkill.exe arguments for the one verified browser pid: forced, and never `/T` (a tree kill could reach processes this tool did not start). */
export function taskkillArgs(pid: number): string[] { return ['/PID', String(pid), '/F']; }

/** The real machine: a detached launcher, fetch for CDP, cmd.exe for TEMP. */
/** `recordDir`: where the launch records live (a test passes a temp folder). */
export function realEdgeDeps(recordDir: string = EDGE_RECORD_DIR): EdgeDeps {
  const recordPath = (port: number): string => join(recordDir, `${port}.json`);
  return {
    launch(exe, args) {
      const c: ChildProcess = spawn(exe, args, { detached: true, stdio: 'ignore' });
      c.unref();
      let gone = false;
      c.once('exit', () => { gone = true; });
      c.once('error', () => { gone = true; });
      return { pid: c.pid, kill: () => { try { if (c.pid) process.kill(c.pid, 'SIGTERM'); } catch { /* gone */ } }, exited: () => gone };
    },
    async answers(endpoint) {
      try { const r = await fetch(new URL('/json/version', endpoint), { signal: AbortSignal.timeout(3000) }); return r.ok; } catch { return false; }
    },
    browserPid: async (endpoint) => browserPidFrom(await cdpCall(endpoint, 'SystemInfo.getProcessInfo', 10_000)),
    commandLine: async (endpoint) => {
      const cl = ((await cdpCall(endpoint, 'SystemInfo.getInfo', 10_000)) as { result?: { commandLine?: unknown } }).result?.commandLine;
      if (typeof cl !== 'string' || cl === '') throw new Error('SystemInfo.getInfo: no commandLine');
      return cl;
    },
    readRecord(port) {
      try {
        const r = JSON.parse(readFileSync(recordPath(port), 'utf8')) as Partial<EdgeRecord>;
        return (r.pid === null || typeof r.pid === 'number') && typeof r.port === 'number' && typeof r.profileWin === 'string' ? { pid: r.pid, port: r.port, profileWin: r.profileWin, launcherPid: r.launcherPid ?? null, startedAt: String(r.startedAt ?? ''), ...(r.browser === 'chrome' ? { browser: 'chrome' as const } : {}) } : null;
      } catch { return null; }
    },
    writeRecord(rec) {
      mkdirSync(recordDir, { recursive: true });
      const tmp = `${recordPath(rec.port)}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(rec));
      renameSync(tmp, recordPath(rec.port));
    },
    removeRecord(port) { rmSync(recordPath(port), { force: true }); },
    closeBrowser: async (endpoint) => { await cdpCall(endpoint, 'Browser.close', 10_000).catch((e: Error) => { if (!/closed the CDP socket/.test(e.message)) throw e; }); },
    killWindowsPid(pid) {
      const r = spawnSync('taskkill.exe', taskkillArgs(pid), { timeout: 15_000, cwd: '/mnt/c', stdio: 'ignore' });
      if (r.status !== 0) spawnSync('powershell.exe', ['-NoProfile', '-Command', `Stop-Process -Id ${pid} -Force`], { timeout: 15_000, cwd: '/mnt/c', stdio: 'ignore' });
    },
    defaultProfileRoot() {
      // cwd on the Windows drive: cmd.exe refuses a UNC working directory with a warning on stdout.
      const r = spawnSync('cmd.exe', ['/c', 'echo %TEMP%'], { encoding: 'utf8', timeout: 10_000, cwd: '/mnt/c' });
      const t = (r.stdout ?? '').trim().split(/\r?\n/).pop()?.trim() ?? '';
      return r.status === 0 && /^[A-Za-z]:\\/.test(t) ? t : null;
    },
    exeExists: (p) => existsSync(p),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (l) => { console.error(l); },
  };
}

export async function main(argv: string[], deps: EdgeDeps = realEdgeDeps(), out: (l: string) => void = (l) => console.log(l)): Promise<number> {
  const USAGE = 'usage: perf-edge --machine main|alt [--browser edge|chrome] [--port 9345] [--profile dw-perf] [--profile-root <Windows dir>] [--edge-exe|--browser-exe <WSL path>] [--window-size 1280,800] [--wait-s N] [--dry-run] [--json]\n       perf-edge stop [--port 9345] [--profile dw-perf]';
  if (argv[0] === 'stop') {
    const rest = argv.slice(1);
    let port = DEFAULT_EDGE_PORT, profile = DEFAULT_EDGE_PROFILE, bad = false;
    for (let i = 0; i < rest.length; i += 2) {
      const v = rest[i + 1];
      if (rest[i] === '--port' && v !== undefined && /^\d+$/.test(v) && Number(v) >= 1024 && Number(v) <= 65535) port = Number(v);
      else if (rest[i] === '--profile' && v !== undefined && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v)) profile = v;
      else bad = true;
    }
    if (bad) { console.error(`[perf-edge] stop takes only --port <1024-65535> and --profile <name>\n${USAGE}`); return EXIT_USAGE; }
    const r = await stopEdge(port, profile, deps);
    console.error(`[perf-edge] ${r.message ?? (r.code === EXIT_UP ? 'stopped' : 'failed')}`);
    return r.code;
  }
  let o: EdgeOptions;
  try { o = parseEdgeArgs(argv); } catch (e) {
    console.error(`[perf-edge] ${(e as Error).message}`);
    console.error(USAGE);
    return EXIT_USAGE;
  }
  const r = await startEdge(o, deps);
  if (r.code !== EXIT_UP) { console.error(`[perf-edge] ${r.message ?? 'failed'}`); return r.code; }
  if (o.dryRun) { console.error(`[perf-edge] ${r.message}`); return EXIT_UP; }
  console.error(`[perf-edge] ${browserLabel(o.browser)} up on ${r.endpoint} (profile ${r.profileWin}); stop it with: npx tsx tools/perf-edge.ts stop --port ${o.port} --profile ${o.profile}`);
  if (o.json) out(JSON.stringify({ pid: r.pid, launcherPid: r.launcherPid, endpoint: r.endpoint, profile: r.profileWin, machine: o.machine, ...recBrowser(o.browser) }));
  else out(`PID=${r.pid}`);
  return EXIT_UP;
}

if (process.argv[1] && /perf-edge\.ts$/.test(process.argv[1])) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e); process.exit(EXIT_START_FAILED); });
}
