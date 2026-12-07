/**
 * perf-edge - start the headless Windows Edge the perf lab attaches to, on the real GPU, from WSL; wait for its CDP endpoint; print its PID.
 *
 *   npx tsx tools/perf-edge.ts --machine main|alt [--port 9345] [--profile dw-perf] [--profile-root <Windows dir>] [--edge-exe <WSL path>]
 *                              [--window-size 1280,800] [--wait-s N] [--dry-run] [--json]
 *   npx tsx tools/perf-edge.ts stop [--port 9345]
 *
 * Until now the launch command lived only in per-night shell scripts (/home/danie/perf-lab/queue-*); this is the same command, in the repo, tested. The flags are the
 * lab's: headless=new, the real GPU through ANGLE/D3D11 (--ignore-gpu-blocklist --use-angle=d3d11), muted (--mute-audio: owner rule, an automated browser never
 * plays sound), a debugging port, a throwaway profile, a 1280x800 window and the touch-less pointer settings the client's UI tiers expect.
 *
 * The machine picks the waiting default, not the flags: the alt PC's cold CDP start is slow (a standard user in Windows session 0), so it waits longer (180 s against 60 s).
 * The Edge path is the same on both (C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe, `/mnt/c/Program Files (x86)/...` from WSL).
 *
 * stdout, for a caller to capture (progress goes to stderr): `PID=<Windows browser pid>`, or one JSON line with --json.
 * STOP it with `stop --port <port>`, which sends the CDP command Browser.close and waits for the port to go quiet; then, only if it is still up, it ends the browser PID that
 * port reported (taskkill, then Stop-Process). Killing the WSL launcher does NOT stop the Edge (measured 2026-12-07: the port kept answering), and a process listing by
 * profile (CIM) is denied to the alt PC's standard user.
 * It never attaches to an Edge it did not start: a port that already answers is exit 10 (the exit-code convention of the perf-lab tools: a skip).
 *
 * Exit: 0 up (or stopped); 3 the browser did not answer CDP in time (an Edge may still be starting: `stop --port` it) or did not stop; 10 the port already answers;
 * 64 bad arguments; 2 could not start.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cdpCall } from './lib/machine-gpu.ts';

export type EdgeMachine = 'main' | 'alt';
export const EDGE_EXE_WSL = '/mnt/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
export const DEFAULT_EDGE_PORT = 9345;
export const DEFAULT_EDGE_PROFILE = 'dw-perf';
export const DEFAULT_WINDOW = '1280,800';
export const EXIT_UP = 0, EXIT_NO_CDP = 3, EXIT_PORT_BUSY = 10, EXIT_USAGE = 64, EXIT_START_FAILED = 2;

/** How long each machine waits for CDP to answer, seconds: the alt PC's cold start is slow. */
export const MACHINE_WAIT_S: Record<EdgeMachine, number> = { main: 60, alt: 180 };

export interface EdgeOptions {
  machine: EdgeMachine;
  port: number;
  profile: string;
  profileRoot: string | null;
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
  const WITH_VALUE = new Set(['machine', 'port', 'profile', 'profile-root', 'edge-exe', 'window-size', 'wait-s']);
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
    machine, port: int('port', DEFAULT_EDGE_PORT, 1024, 65535), profile, profileRoot: root, edgeExe: vals.get('edge-exe') ?? EDGE_EXE_WSL, window,
    waitS: int('wait-s', MACHINE_WAIT_S[machine], 1, 900),
    dryRun: flags.has('dry-run'), json: flags.has('json'),
  };
}

/** The Windows path of the throwaway profile: `<root>\<name>` (root without a trailing backslash). */
export function profileWinPath(root: string, name: string): string { return `${root.replace(/\\+$/, '')}\\${name}`; }

/** The flags the lab's Edge is started with (the command line in the night scripts, 2026-12-04..08). `profileWin` is the Windows path of the profile. */
export function edgeArgs(o: Pick<EdgeOptions, 'port' | 'window'>, profileWin: string): string[] {
  return [
    '--headless=new', '--ignore-gpu-blocklist', '--use-angle=d3d11', '--mute-audio',
    `--remote-debugging-port=${o.port}`, `--user-data-dir=${profileWin}`, `--window-size=${o.window}`,
    '--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2',
  ];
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

export interface EdgeResult { code: number; pid?: number; launcherPid?: number; endpoint?: string; profileWin?: string; attempts?: number; message?: string }

/** The launch flow: refuse a busy port, start Edge, poll CDP for up to `waitS`, read the browser pid. */
export async function startEdge(o: EdgeOptions, d: EdgeDeps): Promise<EdgeResult> {
  const endpoint = `http://127.0.0.1:${o.port}`;
  const root = o.profileRoot ?? d.defaultProfileRoot();
  if (!root) return { code: EXIT_START_FAILED, message: 'cannot find the Windows TEMP folder for the profile (cmd.exe unavailable): pass --profile-root <Windows dir>' };
  const profileWin = profileWinPath(root, o.profile);
  const args = edgeArgs(o, profileWin);
  if (o.dryRun) return { code: EXIT_UP, endpoint, profileWin, message: `DRY RUN: ${o.edgeExe} ${args.join(' ')}` };
  if (!d.exeExists(o.edgeExe)) return { code: EXIT_START_FAILED, message: `Edge not found at ${o.edgeExe} (pass --edge-exe)` };
  if (await d.answers(endpoint)) return { code: EXIT_PORT_BUSY, message: `port ${o.port} already answers CDP: not attaching to an Edge this tool did not start (pick another --port, or \`stop --port ${o.port}\` that one)` };
  const child = d.launch(o.edgeExe, args);
  d.log(`perf-edge: launcher pid ${child.pid ?? '?'}, waiting up to ${o.waitS} s for ${endpoint}`);
  let up = false;
  for (let waited = 0; ; waited += 2) {
    if (await d.answers(endpoint)) { up = true; break; }
    // A launcher that is gone with no answer is dead: msedge.exe hands over to a running instance of the same profile and exits, and that instance has its own port.
    if (child.exited()) return { code: EXIT_NO_CDP, message: `the msedge.exe launcher exited before ${endpoint} answered (is another Edge using profile ${profileWin}?)` };
    if (waited >= o.waitS) break;
    await d.sleep(2000);
  }
  if (!up) return { code: EXIT_NO_CDP, message: `Edge did not answer CDP on ${endpoint} within ${o.waitS} s (cold starts can be slow: raise --wait-s). An Edge may still be starting: \`stop --port ${o.port}\` ends it` };
  try { return { code: EXIT_UP, pid: await d.browserPid(endpoint), launcherPid: child.pid, endpoint, profileWin }; } catch (e) {
    return { code: EXIT_NO_CDP, message: `Edge answered but its process id could not be read: ${(e as Error).message}. \`stop --port ${o.port}\` ends it` };
  }
}

/** Stop the Edge on `port`: CDP Browser.close, wait for the port to go quiet, then (only if it is still up) end the browser pid it reported. */
export async function stopEdge(port: number, d: EdgeDeps): Promise<EdgeResult> {
  const endpoint = `http://127.0.0.1:${port}`;
  if (!(await d.answers(endpoint))) return { code: EXIT_UP, endpoint, message: `nothing answers CDP on port ${port}: already stopped` };
  let pid: number | null = null;
  try { pid = await d.browserPid(endpoint); } catch { /* the close below still works without it */ }
  try { await d.closeBrowser(endpoint); } catch (e) { d.log(`perf-edge: Browser.close: ${(e as Error).message}`); }
  for (let i = 0; i < 8; i++) { await d.sleep(1000); if (!(await d.answers(endpoint))) return { code: EXIT_UP, endpoint, pid: pid ?? undefined, message: `stopped (Browser.close)` }; }
  if (pid !== null) {
    d.log(`perf-edge: port ${port} still answers after Browser.close; ending browser pid ${pid}`);
    d.killWindowsPid(pid);
    for (let i = 0; i < 8; i++) { await d.sleep(1000); if (!(await d.answers(endpoint))) return { code: EXIT_UP, endpoint, pid, message: `stopped (pid ${pid} ended)` }; }
  }
  return { code: EXIT_NO_CDP, message: `port ${port} still answers CDP after Browser.close${pid !== null ? ` and ending pid ${pid}` : ''}` };
}

/** The real machine: a detached launcher, fetch for CDP, cmd.exe for TEMP. */
export function realEdgeDeps(): EdgeDeps {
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
    closeBrowser: async (endpoint) => { await cdpCall(endpoint, 'Browser.close', 10_000).catch((e: Error) => { if (!/closed the CDP socket/.test(e.message)) throw e; }); },
    killWindowsPid(pid) {
      const r = spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { timeout: 15_000, cwd: '/mnt/c', stdio: 'ignore' });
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
  const USAGE = 'usage: perf-edge --machine main|alt [--port 9345] [--profile dw-perf] [--profile-root <Windows dir>] [--edge-exe <WSL path>] [--window-size 1280,800] [--wait-s N] [--dry-run] [--json]\n       perf-edge stop [--port 9345]';
  if (argv[0] === 'stop') {
    const rest = argv.slice(1);
    const bad = rest.length !== 0 && !(rest.length === 2 && rest[0] === '--port' && /^\d+$/.test(rest[1]!) && Number(rest[1]) >= 1024 && Number(rest[1]) <= 65535);
    if (bad) { console.error(`[perf-edge] stop takes only --port <1024-65535>\n${USAGE}`); return EXIT_USAGE; }
    const r = await stopEdge(rest.length ? Number(rest[1]) : DEFAULT_EDGE_PORT, deps);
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
  console.error(`[perf-edge] Edge up on ${r.endpoint} (profile ${r.profileWin}); stop it with: npx tsx tools/perf-edge.ts stop --port ${o.port}`);
  if (o.json) out(JSON.stringify({ pid: r.pid, launcherPid: r.launcherPid, endpoint: r.endpoint, profile: r.profileWin, machine: o.machine }));
  else out(`PID=${r.pid}`);
  return EXIT_UP;
}

if (process.argv[1] && /perf-edge\.ts$/.test(process.argv[1])) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e); process.exit(EXIT_START_FAILED); });
}
