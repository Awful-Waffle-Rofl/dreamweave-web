/**
 * perf-firefox - start and stop the headless lab Windows Firefox the perf lab drives over WebDriver BiDi, from WSL (main PC only, like perf-edge).
 *
 *   npx tsx tools/perf-firefox.ts start   [--port 9346] [--profile dw-perf-ff] [--wait-s N]
 *   npx tsx tools/perf-firefox.ts stop    [--port 9346] [--profile dw-perf-ff]
 *   npx tsx tools/perf-firefox.ts restart [--port 9346] [--profile dw-perf-ff] [--wait-s N]
 *
 * Design: the Firefox lane design (2026-12-11) step 1, and its Step 0 spike. The launch line is the spike's:
 *   "C:\Program Files\Mozilla Firefox\firefox.exe" --headless --no-remote --new-instance --profile <dir> --remote-debugging-port <port> about:blank
 * with a PERSISTENT named profile folder (`%USERPROFILE%\perf-lab-ff\<profile>`, never %TEMP%) whose user.js this tool rewrites on every start from FIREFOX_PREFS.
 *
 * firefoxPrefs() is the ONE definition of the lab's prefs; other tools import it and never copy it. App-update prefs are deliberately NOT in it: app.update.auto and
 * friends exist as strings in Firefox 162's omni.ja, but their effect was not tested, and app.update.auto is held in the install's update settings, not in profile
 * prefs. The browser version is recorded by every run through session.new's browserVersion, which is what the floor key needs.
 *
 * `start` writes a launch record (~/perf-lab/firefox/<port>.json: pid, port, profile folder, command line) and waits for the BiDi endpoint to answer, failing with exit 3
 * (not hanging) when it does not: a second Firefox on a locked profile exits silently. A port that already answers is exit 10 and nothing is started. A bare BiDi
 * `session.status` that says ready:false means a detached session holds the browser (a dropped socket does not free it, spike (b)): `start` reports it, `restart` ends it.
 *
 * `stop` sends BiDi browser.close first (needs a free session); only when the recorded PID is still alive, its CommandLine names this profile and port, and its parent is
 * not itself a lab process (the lab command line shows on the main process AND one child, spike (h)), does it `taskkill /F /PID` (no /T). Anything else is exit 10
 * and nothing is closed or killed. It never touches another firefox.exe.
 *
 * Exit: 0 ok; 2 could not start; 3 did not answer / did not stop; 10 port busy, or the Firefox is not provably this tool's; 64 bad arguments.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const FIREFOX_EXE_WSL = '/mnt/c/Program Files/Mozilla Firefox/firefox.exe';
export const FIREFOX_EXE_WIN = 'C:\\Program Files\\Mozilla Firefox\\firefox.exe';
export const DEFAULT_FIREFOX_PORT = 9346;
/** The lab Firefox's BiDi endpoint on its default port. The ONE definition: game-session-firefox (DEFAULT_ATTACH_BIDI) and perf-browser (DEFAULT_ATTACH_BIDI_URL) re-export it. */
export const DEFAULT_LAB_BIDI_URL = `ws://127.0.0.1:${DEFAULT_FIREFOX_PORT}/session`;
export const DEFAULT_FIREFOX_PROFILE = 'dw-perf-ff';
/** The folder (under the Windows user profile) that holds every lab Firefox profile; a command line that names it is a lab process, never the owner's. */
export const LAB_ROOT_DIRNAME = 'perf-lab-ff';
export const DEFAULT_WAIT_S = 60;
export const FIREFOX_RECORD_DIR = join(homedir(), 'perf-lab', 'firefox');
export const EXIT_OK = 0, EXIT_START_FAILED = 2, EXIT_NO_ANSWER = 3, EXIT_BUSY = 10, EXIT_USAGE = 64;

export type PrefValue = string | number | boolean;
export interface FirefoxPref { name: string; value: PrefValue; why: string }

/**
 * The lab's user.js, defined here and nowhere else. Every pref was shown to change behaviour against a control in the spike (items e, f, g, i).
 * Autoplay is left blocked on purpose (no media.autoplay.* pref): with media.volume_scale 0.0 these are two independent mute guards.
 * `downloadDirWin` is the Windows folder moz:profiler.stop writes to (kept out of the owner's Downloads).
 */
export function firefoxPrefs(downloadDirWin: string): FirefoxPref[] {
  return [
    { name: 'privacy.reduceTimerPrecision', value: false, why: 'performance.now() step 1 ms -> 0.02 ms' },
    { name: 'media.volume_scale', value: '0.0', why: 'silences all audio (string pref; owner rule: an automated browser never plays sound)' },
    { name: 'webgl.sanitize-unmasked-renderer', value: false, why: 'the unmasked WebGL renderer names the real GPU and driver' },
    { name: 'browser.download.folderList', value: 2, why: 'moz:profiler.stop writes to the pref download dir' },
    { name: 'browser.download.dir', value: downloadDirWin, why: 'the lab downloads folder, not the owner Downloads' },
    { name: 'ui.primaryPointerCapabilities', value: 6, why: 'fine + hover: a PC with no mouse attached (SSH session) otherwise gets the client phone/tablet notice and never boots' },
    { name: 'ui.allPointerCapabilities', value: 6, why: 'as above, for (any-pointer: fine); the Edge lane does this with --blink-settings' },
  ];
}

/** One `user_pref(...)` line per pref, string values JSON-escaped (backslashes in Windows paths doubled). */
export function renderUserJs(prefs: readonly FirefoxPref[]): string {
  return prefs.map((p) => `user_pref(${JSON.stringify(p.name)}, ${JSON.stringify(p.value)}); // ${p.why}`).join('\n') + '\n';
}

export type Command = 'start' | 'stop' | 'restart';
export interface FirefoxOptions { command: Command; port: number; profile: string; waitS: number }

export function parseFirefoxArgs(argv: readonly string[]): FirefoxOptions {
  const cmd = argv[0];
  if (cmd !== 'start' && cmd !== 'stop' && cmd !== 'restart') throw new Error('the first argument must be start, stop or restart');
  const vals = new Map<string, string>();
  const allowed = new Set(cmd === 'stop' ? ['port', 'profile'] : ['port', 'profile', 'wait-s']);
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) throw new Error(`unexpected argument ${JSON.stringify(a)}`);
    const k = a.slice(2);
    if (!allowed.has(k)) throw new Error(`unknown option ${a}`);
    const v = argv[++i];
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`);
    vals.set(k, v);
  }
  const int = (k: string, dflt: number, lo: number, hi: number): number => {
    const raw = vals.get(k);
    if (raw === undefined) return dflt;
    if (!/^\d+$/.test(raw) || Number(raw) < lo || Number(raw) > hi) throw new Error(`--${k} must be an integer from ${lo} to ${hi}, got ${JSON.stringify(raw)}`);
    return Number(raw);
  };
  const profile = vals.get('profile') ?? DEFAULT_FIREFOX_PROFILE;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(profile)) throw new Error(`--profile must be letters, digits, . _ - only, got ${JSON.stringify(profile)}`);
  if (/[. ]$/.test(profile) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(profile)) throw new Error(`--profile ${JSON.stringify(profile)} is a reserved Windows name or ends in a dot or space`);
  if (profile.toLowerCase() === 'downloads') throw new Error('--profile downloads is reserved: it is the lab downloads folder');
  return { command: cmd, port: int('port', DEFAULT_FIREFOX_PORT, 1024, 65535), profile, waitS: int('wait-s', DEFAULT_WAIT_S, 1, 600) };
}

/** The lab folder under the Windows user profile: `<home>\perf-lab-ff` holds one folder per profile name plus `downloads`. */
export function labRoot(userProfileWin: string): string { return `${userProfileWin.replace(/\\+$/, '')}\\${LAB_ROOT_DIRNAME}`; }
export function profileWinPath(userProfileWin: string, name: string): string { return `${labRoot(userProfileWin)}\\${name}`; }
export function downloadsWinPath(userProfileWin: string): string { return `${labRoot(userProfileWin)}\\downloads`; }

/** The firefox.exe arguments (the spike's launch line). */
export function firefoxArgs(port: number, profileWin: string): string[] {
  return ['--headless', '--no-remote', '--new-instance', '--profile', profileWin, '--remote-debugging-port', String(port), 'about:blank'];
}

/** What `start` records so `stop` can find the process: pid, port and profile folder are what `stop` checks (against the live process and the computed lab path); `commandLine` is informational only. */
export interface FirefoxRecord { pid: number; port: number; profileWin: string; commandLine: string; startedAt: string }

/** Win32_Process facts about one pid; null when no such process. `parentCommandLine` is null when the parent is gone or unreadable. */
export interface ProcInfo { commandLine: string; parentPid: number; parentCommandLine: string | null }

/** True when `commandLine` carries `--profile <profileWin>` (quoted or not) and `--remote-debugging-port <port>` (space or = form). Pure. */
export function namesLab(commandLine: string, port: number, profileWin: string): boolean { return labMismatch(commandLine, port, profileWin) === null; }

function labMismatch(commandLine: string, port: number, profileWin: string): string | null {
  if (!new RegExp(`(^|\\s)--remote-debugging-port(?:=|\\s+)${port}(\\s|$)`).test(commandLine)) return `its command line has no --remote-debugging-port ${port}`;
  const m = /(?:^|\s)--profile(?:=|\s+)(?:"([^"]*)"|(\S+))/.exec(commandLine);
  const dir = m ? (m[1] ?? m[2] ?? '') : '';
  if (dir.replace(/\\+$/, '').toLowerCase() !== profileWin.replace(/\\+$/, '').toLowerCase()) return `its --profile is ${JSON.stringify(dir)}, not ${JSON.stringify(profileWin)}`;
  return null;
}

export type StopDecision = { action: 'gone' } | { action: 'kill' } | { action: 'refuse'; why: string };

/**
 * The stop decision for the recorded pid, from facts only (pure). Dead pid: gone. Alive: the command line must name this port and profile, and the parent must NOT
 * (the recorded pid is the lab's main process, not the child that repeats its arguments). The pid reappearing as someone else's process is a mismatch, never a kill.
 */
export function decideStop(rec: FirefoxRecord, port: number, profile: string, info: ProcInfo | null, expectedProfileWin?: string): StopDecision {
  if (expectedProfileWin !== undefined && rec.profileWin.replace(/\\+$/, '').toLowerCase() !== expectedProfileWin.replace(/\\+$/, '').toLowerCase()) return { action: 'refuse', why: `the launch record's profile ${rec.profileWin} is not the lab path ${expectedProfileWin}` };
  if (rec.port !== port) return { action: 'refuse', why: `the launch record is for port ${rec.port}` };
  if (!rec.profileWin.toLowerCase().endsWith(`\\${profile}`.toLowerCase())) return { action: 'refuse', why: `the launch record's profile ${rec.profileWin} is not ${profile}` };
  if (info === null) return { action: 'gone' };
  const bad = labMismatch(info.commandLine, port, rec.profileWin);
  if (bad) return { action: 'refuse', why: `recorded pid ${rec.pid} is not the lab Firefox: ${bad}` };
  if (info.parentCommandLine !== null && namesLab(info.parentCommandLine, port, rec.profileWin)) {
    return { action: 'refuse', why: `recorded pid ${rec.pid} is a child of the lab Firefox (parent ${info.parentPid} names the lab profile), not its main process` };
  }
  return { action: 'kill' };
}

/** What a bare BiDi `session.status` answered; null when nothing answered in time. */
export interface BidiStatus { ready: boolean; message: string }

/** Everything that touches the machine, so the flow is testable with fakes. */
export interface FirefoxDeps {
  /** Bare session.status over ws://127.0.0.1:<port>/session (no session of our own). */
  status(port: number): Promise<BidiStatus | null>;
  /** session.new then browser.close on a free session. Throws when it cannot. */
  closeBrowser(port: number): Promise<void>;
  /** The Windows user profile folder (cmd.exe %USERPROFILE%), or null. */
  userProfile(): string | null;
  exeExists(path: string): boolean;
  /** Create the profile and downloads folders and (re)write user.js. */
  prepareProfile(profileWin: string, downloadsWin: string, userJs: string): void;
  /** Start-Process -PassThru: the Windows pid. */
  launch(exeWin: string, args: string[]): number;
  /** null: no such process. 'unknown': the process table could not be read (timeout, PowerShell failure, unparseable output): never read that as gone. */
  processInfo(pid: number): ProcInfo | null | 'unknown';
  /** Verify AND kill in one PowerShell call: re-reads the pid, applies the lab test (port, profile, parent not lab) and only then taskkill /F /PID (no /T). */
  killVerified(pid: number, port: number, profileWin: string): 'killed' | 'absent' | 'mismatch' | 'unknown';
  now(): number;
  readRecord(port: number): FirefoxRecord | null;
  writeRecord(rec: FirefoxRecord): void;
  removeRecord(port: number): void;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

export interface FirefoxResult { code: number; pid?: number; profileWin?: string; stuck?: boolean; message: string }

const STUCK_HINT = (port: number): string => `a detached BiDi session holds the Firefox on port ${port} (session.status ready:false; a dropped socket does not free it): run \`restart\``;

const isAscii = (s: string): boolean => /^[\x20-\x7E]*$/.test(s);

export async function startFirefox(o: FirefoxOptions, d: FirefoxDeps): Promise<FirefoxResult> {
  const answer = await d.status(o.port);
  if (answer) {
    const stuck = !answer.ready;
    return { code: EXIT_BUSY, stuck, message: `port ${o.port} already answers BiDi: nothing started. ${stuck ? STUCK_HINT(o.port) : 'It is free (ready:true); `stop` it first if it is the lab Firefox.'}` };
  }
  if (!d.exeExists(FIREFOX_EXE_WSL)) return { code: EXIT_START_FAILED, message: `Firefox not found at ${FIREFOX_EXE_WSL}` };
  const home = d.userProfile();
  if (!home) return { code: EXIT_START_FAILED, message: 'cannot read the Windows user profile folder (cmd.exe unavailable)' };
  if (!isAscii(home)) return { code: EXIT_START_FAILED, message: `the Windows user profile folder ${JSON.stringify(home)} is not plain ASCII: the cmd.exe output cannot be trusted as a path` };
  const profileWin = profileWinPath(home, o.profile);
  const downloadsWin = downloadsWinPath(home);
  // A live record is never overwritten: a Firefox of ours that is still starting (or held) must be stopped, not orphaned by a second launch.
  const old = d.readRecord(o.port);
  if (old) {
    const oi = old.pid > 0 ? d.processInfo(old.pid) : null;
    if (oi === 'unknown') return { code: EXIT_NO_ANSWER, message: `the launch record names pid ${old.pid} but the process table could not be read: nothing started, record kept` };
    if (oi !== null && decideStop(old, o.port, o.profile, oi, profileWin).action === 'kill') {
      return { code: EXIT_BUSY, message: `a lab Firefox (pid ${old.pid}) from an earlier start is still alive on port ${o.port} (starting or held): nothing started. Wait and retry, or \`stop\` / \`restart\`` };
    }
    d.removeRecord(o.port); // dead pid, or the pid now belongs to another process: the record is stale
  }
  d.prepareProfile(profileWin, downloadsWin, renderUserJs(firefoxPrefs(downloadsWin)));
  const args = firefoxArgs(o.port, profileWin);
  const pid = d.launch(FIREFOX_EXE_WIN, args);
  const first = d.processInfo(pid);
  try {
    d.writeRecord({ pid, port: o.port, profileWin, commandLine: first !== null && first !== 'unknown' ? first.commandLine : '', startedAt: new Date().toISOString() });
  } catch (e) {
    // An unrecorded Firefox could never be stopped by this tool: end the one just launched (verified in the same call) before failing.
    const k = d.killVerified(pid, o.port, profileWin);
    return { code: EXIT_START_FAILED, message: `could not write the launch record (${(e as Error).message}); the just-launched pid ${pid} was ${k === 'killed' ? 'ended' : `not ended (${k}): end it by hand`}` };
  }
  d.log(`perf-firefox: pid ${pid}, waiting up to ${o.waitS} s for BiDi on port ${o.port}`);
  const end = d.now() + o.waitS * 1000;
  for (;;) {
    const s = await d.status(o.port);
    if (s) return { code: EXIT_OK, pid, profileWin, stuck: !s.ready, message: `up on ws://127.0.0.1:${o.port}/session (profile ${profileWin}, session.status ready:${s.ready})` };
    // A second Firefox on a locked profile hands over / exits silently: a dead pid with no answer will never answer. 'unknown' keeps waiting.
    if (d.processInfo(pid) === null) {
      if (d.readRecord(o.port)?.pid === pid) d.removeRecord(o.port);
      return { code: EXIT_NO_ANSWER, message: `the Firefox (pid ${pid}) exited before port ${o.port} answered (is another Firefox using profile ${profileWin}?)` };
    }
    if (d.now() >= end) break;
    await d.sleep(2000);
  }
  return { code: EXIT_NO_ANSWER, message: `port ${o.port} did not answer BiDi within ${o.waitS} s; the launch record is kept: \`stop --port ${o.port} --profile ${o.profile}\` ends pid ${pid} once verified` };
}

export async function stopFirefox(port: number, profile: string, d: FirefoxDeps): Promise<FirefoxResult> {
  const refuse = (why: string): FirefoxResult => ({ code: EXIT_BUSY, message: `the Firefox on port ${port} is not provably the one perf-firefox started (${why}): nothing was closed or killed` });
  const unreadable = (what: string): FirefoxResult => ({ code: EXIT_NO_ANSWER, message: `${what}: nothing was closed or killed, the launch record is kept` });
  const rec = d.readRecord(port);
  const answer = await d.status(port);
  if (!rec) return answer ? refuse('no launch record for this port') : { code: EXIT_OK, message: `nothing answers on port ${port} and there is no record: already stopped` };
  const home = d.userProfile();
  if (!home || !isAscii(home)) return unreadable('cannot read a plain-ASCII Windows user profile folder to compute the lab profile path');
  const expected = profileWinPath(home, profile);
  const info = rec.pid > 0 ? d.processInfo(rec.pid) : null;
  if (info === 'unknown') return unreadable(`could not read the process table for pid ${rec.pid}`);
  const dec = decideStop(rec, port, profile, info, expected);
  if (dec.action === 'refuse') return refuse(dec.why);
  if (dec.action === 'gone') {
    if (answer) return refuse(`recorded pid ${rec.pid} is gone but something else answers on the port`);
    d.removeRecord(port);
    return { code: EXIT_OK, message: `recorded pid ${rec.pid} is gone: already stopped` };
  }
  // "Gone" = absent, or no longer the lab Firefox (a reused pid is not ours to wait on or kill). 'unknown' is not gone.
  const gone = async (secs: number): Promise<boolean> => {
    for (let i = 0; i < secs; i++) {
      await d.sleep(1000);
      const i2 = d.processInfo(rec.pid);
      if (i2 === null) return true;
      if (i2 !== 'unknown' && decideStop(rec, port, profile, i2, expected).action !== 'kill') return true;
    }
    return false;
  };
  if (answer?.ready) {
    try { await d.closeBrowser(port); } catch (e) { d.log(`perf-firefox: browser.close: ${(e as Error).message}`); }
    if (await gone(8)) { d.removeRecord(port); return { code: EXIT_OK, pid: rec.pid, message: 'stopped (browser.close)' }; }
  } else if (answer) d.log(`perf-firefox: ${STUCK_HINT(port)}; ending the verified pid`);
  // The verdict above is old (the close wait took seconds): re-read and re-decide immediately before the kill, and let the kill call verify once more in the same PowerShell run.
  const fresh = d.processInfo(rec.pid);
  if (fresh === 'unknown') return unreadable(`could not re-read the process table for pid ${rec.pid} before the kill`);
  if (fresh === null) { d.removeRecord(port); return { code: EXIT_OK, pid: rec.pid, message: 'stopped (process gone before the kill)' }; }
  const dec2 = decideStop(rec, port, profile, fresh, expected);
  if (dec2.action === 'refuse') { d.removeRecord(port); return { code: EXIT_BUSY, message: `pid ${rec.pid} is no longer the lab Firefox (${dec2.why}): nothing was killed` }; }
  d.log(`perf-firefox: ending verified pid ${rec.pid}`);
  const k = d.killVerified(rec.pid, port, rec.profileWin);
  if (k === 'mismatch') return refuse(`pid ${rec.pid} stopped matching at the moment of the kill`);
  if (k === 'unknown') return unreadable(`the verified kill of pid ${rec.pid} could not run`);
  if (k === 'absent' || (await gone(8))) { d.removeRecord(port); return { code: EXIT_OK, pid: rec.pid, message: `stopped (pid ${rec.pid} ended)` }; }
  return { code: EXIT_NO_ANSWER, message: `pid ${rec.pid} is still alive after browser.close and taskkill` };
}

/** taskkill.exe arguments for the one verified pid: forced, never `/T`. */
export function taskkillArgs(pid: number): string[] { return ['/PID', String(pid), '/F']; }

/** PowerShell single-quoted literal (the values passed here are ASCII-checked or numeric). */
export const psq = (v: string | number): string => `'${String(v).replace(/'/g, "''")}'`;

/**
 * PowerShell `Get-LabProc <pid>`: $null when there is no such process, else its command line and parent pid. CIM first; where CIM is denied (the alt PC's standard user,
 * docs/perf-lab.md section 6) it asks the process itself (NtQueryInformationProcess, which a user may do for their own processes). A live process that cannot be
 * opened reads as an empty command line (so: not ours), unless it is a firefox, which throws (so: unknown, never stale and never killed).
 */
export const PROC_READ_PS = [
  `function Get-LabProc([int]$n) {`,
  `  try { $c = Get-CimInstance Win32_Process -Filter "ProcessId=$n"; if (-not $c) { return $null }; return [pscustomobject]@{ commandLine = [string]$c.CommandLine; parentPid = [int]$c.ParentProcessId } } catch {}`,
  `  $g = Get-Process -Id $n -ErrorAction SilentlyContinue; if (-not $g) { return $null }`,
  `  if (-not ('LabProc' -as [type])) { Add-Type -TypeDefinition @'`,
  `using System; using System.Runtime.InteropServices;`,
  `public static class LabProc {`,
  `  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int access, bool inherit, int id);`,
  `  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);`,
  `  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, IntPtr buf, int len, out int ret);`,
  `  public static object[] Read(int id) {`,
  `    IntPtr h = OpenProcess(0x1000, false, id); if (h == IntPtr.Zero) return null;`,
  `    IntPtr buf = Marshal.AllocHGlobal(65536);`,
  `    try {`,
  `      int ret; if (NtQueryInformationProcess(h, 0, buf, IntPtr.Size * 6, out ret) != 0) return null;`,
  `      int parent = (int)Marshal.ReadIntPtr(buf, IntPtr.Size * 5).ToInt64();`,
  `      if (NtQueryInformationProcess(h, 60, buf, 65536, out ret) != 0) return null;`,
  `      int bytes = (ushort)Marshal.ReadInt16(buf);`,
  `      return new object[] { bytes == 0 ? "" : Marshal.PtrToStringUni(Marshal.ReadIntPtr(buf, IntPtr.Size), bytes / 2), parent };`,
  `    } finally { Marshal.FreeHGlobal(buf); CloseHandle(h); }`,
  `  }`,
  `}`,
  `'@ }`,
  `  $f = [LabProc]::Read($n); if ($f) { return [pscustomobject]@{ commandLine = [string]$f[0]; parentPid = [int]$f[1] } }`,
  `  if ($g.ProcessName -eq 'firefox') { throw "firefox $n cannot be read" }`,
  `  return [pscustomobject]@{ commandLine = ''; parentPid = 0 }`,
  `}`,
].join('\n');

/** The PowerShell that reads one pid: `ABSENT` when there is no such process, else one compact JSON line. Numeric pid only. */
export function procInfoScript(pid: number): string {
  if (!Number.isInteger(pid) || pid < 1) throw new Error(`bad pid ${pid}`);
  return [
    `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'`,
    PROC_READ_PS,
    `$p = Get-LabProc ${pid}; if (-not $p) { 'ABSENT'; exit 0 }; $q = if ($p.parentPid -gt 0) { Get-LabProc $p.parentPid }`,
    `[pscustomobject]@{ commandLine = $p.commandLine; parentPid = $p.parentPid; parentCommandLine = $(if ($q) { $q.commandLine } else { $null }) } | ConvertTo-Json -Compress`,
  ].join('\n');
}

/**
 * Verify and kill in ONE PowerShell run: re-read the pid, require --remote-debugging-port <port> and --profile <profileWin> on its command line and NOT on its parent's
 * (the lab child), and only then `taskkill /PID n /F` (never /T). Prints KILLED, ABSENT or MISMATCH. The same test as decideStop, kept short by design.
 */
export function verifyKillScript(pid: number, port: number, profileWin: string): string {
  if (!Number.isInteger(pid) || pid < 1 || !Number.isInteger(port)) throw new Error(`bad pid/port ${pid}/${port}`);
  return [
    `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; $prof = ${psq(profileWin.replace(/\\+$/, ''))}; $port = ${port}`,
    PROC_READ_PS,
    `$re = '(^|\\s)--remote-debugging-port(=|\\s+)' + $port + '(\\s|$)'; $rp = '(^|\\s)--profile(=|\\s+)"?' + [regex]::Escape($prof) + '\\\\?"?(\\s|$)'`,
    `$p = Get-LabProc ${pid}; if (-not $p) { 'ABSENT'; exit 0 }`,
    `$cl = $p.commandLine; $q = if ($p.parentPid -gt 0) { Get-LabProc $p.parentPid }; $pcl = if ($q) { $q.commandLine } else { '' }`,
    `$ours = ($cl -imatch $re) -and ($cl -imatch $rp); $childOfLab = ($pcl -imatch $re) -and ($pcl -imatch $rp)`,
    `if (-not $ours -or $childOfLab) { 'MISMATCH'; exit 0 }`,
    // taskkill.exe can be refused (the alt PC's standard user) and a native command's failure does not stop the script: end that one pid through .NET instead, which throws if it cannot.
    `& taskkill.exe ${taskkillArgs(pid).join(' ')} | Out-Null; if ($LASTEXITCODE -ne 0) { Stop-Process -Id ${pid} -Force }; 'KILLED'`,
  ].join('\n');
}

/** Windows PowerShell -EncodedCommand argument for a script (UTF-16LE base64), so no quoting survives the WSL -> Windows hop. */
export function encodePs(script: string): string[] { return ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')]; }

function ps(script: string): { status: number | null; stdout: string } {
  const r = spawnSync('powershell.exe', encodePs(script), { encoding: 'utf8', timeout: 30_000, cwd: '/mnt/c' });
  return { status: r.status, stdout: (r.stdout ?? '').replace(/\r/g, '') };
}

/** `C:\a\b` -> `/mnt/c/a/b`. */
export function winToWsl(p: string): string { return p.replace(/^([A-Za-z]):/, (_, l: string) => `/mnt/${l.toLowerCase()}`).replace(/\\/g, '/'); }

/** Real BiDi over node's global WebSocket. `fn` gets a `call(method, params)` on a fresh connection. */
async function bidi<T>(port: number, timeoutMs: number, fn: (call: (method: string, params?: object) => Promise<{ type: string; result?: any; error?: string; message?: string }>) => Promise<T>): Promise<T> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/session`);
  const pending = new Map<number, (m: any) => void>();
  let id = 0;
  const timer = setTimeout(() => { try { ws.close(); } catch { /* closed */ } }, timeoutMs);
  try {
    await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error('ws error')); ws.onclose = () => rej(new Error('ws closed')); });
    ws.onmessage = (ev) => { const m = JSON.parse(String(ev.data)); const cb = pending.get(m.id); if (cb) { pending.delete(m.id); cb(m); } };
    ws.onclose = () => { for (const cb of pending.values()) cb({ type: 'error', error: 'closed', message: 'socket closed' }); };
    return await fn((method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); }));
  } finally { clearTimeout(timer); try { ws.close(); } catch { /* closed */ } }
}

export function realFirefoxDeps(recordDir: string = FIREFOX_RECORD_DIR): FirefoxDeps {
  const recordPath = (port: number): string => join(recordDir, `${port}.json`);
  return {
    async status(port) {
      try {
        const r = await bidi(port, 4000, (call) => call('session.status'));
        return r.type === 'success' ? { ready: r.result?.ready === true, message: String(r.result?.message ?? '') } : null;
      } catch { return null; }
    },
    async closeBrowser(port) {
      await bidi(port, 10_000, async (call) => {
        const n = await call('session.new', { capabilities: {} });
        if (n.type !== 'success') throw new Error(`session.new: ${n.message ?? n.error}`);
        await call('browser.close');
      });
    },
    userProfile() {
      const r = spawnSync('cmd.exe', ['/c', 'echo %USERPROFILE%'], { encoding: 'utf8', timeout: 10_000, cwd: '/mnt/c' });
      const t = (r.stdout ?? '').trim().split(/\r?\n/).pop()?.trim() ?? '';
      return r.status === 0 && /^[A-Za-z]:\\/.test(t) ? t : null;
    },
    exeExists: (p) => existsSync(p),
    prepareProfile(profileWin, downloadsWin, userJs) {
      mkdirSync(winToWsl(profileWin), { recursive: true });
      mkdirSync(winToWsl(downloadsWin), { recursive: true });
      writeFileSync(join(winToWsl(profileWin), 'user.js'), userJs);
    },
    launch(exeWin, args) {
      const argList = args.map((a) => `'${(/\s/.test(a) ? `"${a}"` : a).replace(/'/g, "''")}'`).join(',');
      const r = ps(`$p = Start-Process -FilePath '${exeWin.replace(/'/g, "''")}' -ArgumentList @(${argList}) -PassThru; $p.Id`);
      const pid = Number(r.stdout.trim().split('\n').pop());
      if (r.status !== 0 || !Number.isInteger(pid) || pid < 1) throw new Error(`Start-Process failed: ${r.stdout.trim()}`);
      return pid;
    },
    processInfo(pid) {
      const r = ps(procInfoScript(pid));
      const t = r.stdout.trim();
      if (r.status !== 0) return 'unknown';
      if (t === 'ABSENT') return null;
      try { const j = JSON.parse(t); return { commandLine: String(j.commandLine ?? ''), parentPid: Number(j.parentPid), parentCommandLine: j.parentCommandLine === null ? null : String(j.parentCommandLine) }; } catch { return 'unknown'; }
    },
    killVerified(pid, port, profileWin) {
      const t = ps(verifyKillScript(pid, port, profileWin)).stdout.trim().split('\n').pop() ?? '';
      return t === 'KILLED' ? 'killed' : t === 'ABSENT' ? 'absent' : t === 'MISMATCH' ? 'mismatch' : 'unknown';
    },
    now: () => Date.now(),
    readRecord(port) {
      try {
        const r = JSON.parse(readFileSync(recordPath(port), 'utf8')) as Partial<FirefoxRecord>;
        return typeof r.pid === 'number' && typeof r.port === 'number' && typeof r.profileWin === 'string' ? { pid: r.pid, port: r.port, profileWin: r.profileWin, commandLine: String(r.commandLine ?? ''), startedAt: String(r.startedAt ?? '') } : null;
      } catch { return null; }
    },
    writeRecord(rec) {
      mkdirSync(recordDir, { recursive: true });
      const tmp = `${recordPath(rec.port)}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(rec));
      renameSync(tmp, recordPath(rec.port));
    },
    removeRecord(port) { rmSync(recordPath(port), { force: true }); },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    log: (l) => { console.error(l); },
  };
}

export async function main(argv: string[], deps: FirefoxDeps = realFirefoxDeps()): Promise<number> {
  const USAGE = 'usage: perf-firefox start|restart [--port 9346] [--profile dw-perf-ff] [--wait-s N]\n       perf-firefox stop [--port 9346] [--profile dw-perf-ff]';
  let o: FirefoxOptions;
  try { o = parseFirefoxArgs(argv); } catch (e) { console.error(`[perf-firefox] ${(e as Error).message}\n${USAGE}`); return EXIT_USAGE; }
  const say = (r: FirefoxResult): number => { console.error(`[perf-firefox] ${r.message}`); return r.code; };
  if (o.command === 'stop') return say(await stopFirefox(o.port, o.profile, deps));
  if (o.command === 'restart') {
    const s = await stopFirefox(o.port, o.profile, deps);
    if (s.code !== EXIT_OK) return say(s);
    console.error(`[perf-firefox] ${s.message}`);
  }
  const r = await startFirefox(o, deps);
  if (r.code === EXIT_OK) console.log(`PID=${r.pid}`);
  return say(r);
}

if (process.argv[1] && /perf-firefox\.ts$/.test(process.argv[1])) {
  main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e); process.exit(EXIT_START_FAILED); });
}
