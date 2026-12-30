/**
 * Self-test for tools/perf-firefox.ts (pure and fakes, no browser).
 * Usage: npx tsx tools/perf-firefox.selftest.ts   (exit 1 on a failed check)
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decideStop, downloadsWinPath, encodePs, firefoxArgs, procInfoScript, verifyKillScript, taskkillArgs, firefoxPrefs, main, parseFirefoxArgs, profileWinPath, realFirefoxDeps, renderUserJs, startFirefox, stopFirefox, winToWsl,
  type BidiStatus, type FirefoxDeps, type FirefoxRecord, type ProcInfo,
} from './perf-firefox.ts';

setTimeout(() => { console.error('selftest watchdog: still running after 30 s'); process.exit(1); }, 30_000).unref();
let fail = 0;
const check = (name: string, ok: boolean, detail = '') => { if (!ok) { fail++; console.error(`FAIL ${name} ${detail}`); } else console.log(`ok   ${name} ${detail}`); };
const throws = (f: () => unknown): boolean => { try { f(); return false; } catch { return true; } };

const HOME = 'C:\\Users\\jdoe';
const PROFILE = profileWinPath(HOME, 'dw-perf-ff');
const LAB_CL = `"C:\\Program Files\\Mozilla Firefox\\firefox.exe" --headless --no-remote --new-instance --profile ${PROFILE} --remote-debugging-port 9346 about:blank `;
const OWNER_CL = '"C:\\Program Files\\Mozilla Firefox\\firefox.exe" ';

// --- args
const d0 = parseFirefoxArgs(['start']);
check('defaults: port 9346, profile dw-perf-ff', d0.port === 9346 && d0.profile === 'dw-perf-ff' && d0.command === 'start');
check('explicit flags', parseFirefoxArgs(['restart', '--port', '9400', '--profile', 'x.y', '--wait-s', '5']).port === 9400);
check('no command is refused', throws(() => parseFirefoxArgs([])));
check('unknown command refused', throws(() => parseFirefoxArgs(['launch'])));
check('unknown flag refused', throws(() => parseFirefoxArgs(['start', '--machine', 'main'])));
check('stop refuses --wait-s', throws(() => parseFirefoxArgs(['stop', '--wait-s', '5'])));
check('port below 1024 refused', throws(() => parseFirefoxArgs(['start', '--port', '80'])));
check('non-numeric port refused', throws(() => parseFirefoxArgs(['start', '--port', '93x'])));
check('profile with a path separator refused', throws(() => parseFirefoxArgs(['start', '--profile', '..\\evil'])));
check('flag without value refused', throws(() => parseFirefoxArgs(['start', '--port'])));
check('stray positional refused', throws(() => parseFirefoxArgs(['start', 'oops'])));

// --- paths, launch line, prefs
check('profile folder is persistent, under the user profile', PROFILE === 'C:\\Users\\jdoe\\perf-lab-ff\\dw-perf-ff' && !/temp/i.test(PROFILE));
check('launch line (spike)', firefoxArgs(9346, PROFILE).join(' ') === `--headless --no-remote --new-instance --profile ${PROFILE} --remote-debugging-port 9346 about:blank`);
check('winToWsl', winToWsl('C:\\Users\\jdoe\\x') === '/mnt/c/Users/jdoe/x');
check('encodePs is UTF-16LE base64', Buffer.from(encodePs('echo 1')[3]!, 'base64').toString('utf16le') === 'echo 1');
const prefs = firefoxPrefs(downloadsWinPath(HOME));
const byName = Object.fromEntries(prefs.map((p) => [p.name, p.value]));
check('pref list is exactly the confirmed seven', prefs.length === 7 && byName['ui.primaryPointerCapabilities'] === 6 && byName['ui.allPointerCapabilities'] === 6 && byName['privacy.reduceTimerPrecision'] === false && byName['media.volume_scale'] === '0.0' && byName['webgl.sanitize-unmasked-renderer'] === false && byName['browser.download.folderList'] === 2 && byName['browser.download.dir'] === 'C:\\Users\\jdoe\\perf-lab-ff\\downloads', JSON.stringify(byName));
check('no autoplay and no app-update pref (autoplay stays blocked; update prefs unverified)', !prefs.some((p) => /autoplay|app\.update/.test(p.name)));
const js = renderUserJs(prefs);
check('user.js: volume_scale is a string, booleans bare, path escaped', js.includes('user_pref("media.volume_scale", "0.0");') && js.includes('user_pref("privacy.reduceTimerPrecision", false);') && js.includes('user_pref("browser.download.folderList", 2);') && js.includes('"C:\\\\Users\\\\jdoe\\\\perf-lab-ff\\\\downloads"'), js);
check('user.js: one line per pref', js.trimEnd().split('\n').length === 7);

// --- record read/write (real deps over a temp dir)
const tmp = mkdtempSync(join(tmpdir(), 'perf-firefox-selftest-'));
try {
  const real = realFirefoxDeps(tmp);
  const rec: FirefoxRecord = { pid: 4242, port: 9346, profileWin: PROFILE, commandLine: LAB_CL, startedAt: '2026-12-11T00:00:00Z' };
  check('no record before write', real.readRecord(9346) === null);
  real.writeRecord(rec);
  check('record round-trips', JSON.stringify(real.readRecord(9346)) === JSON.stringify(rec));
  check('record is per port', real.readRecord(9347) === null);
  real.removeRecord(9346);
  check('record removed', real.readRecord(9346) === null);
} finally { rmSync(tmp, { recursive: true, force: true }); }

// --- stop decision (pure)
const rec: FirefoxRecord = { pid: 4242, port: 9346, profileWin: PROFILE, commandLine: LAB_CL, startedAt: '' };
const mainInfo: ProcInfo = { commandLine: LAB_CL, parentPid: 100, parentCommandLine: 'explorer.exe' };
check('decide: main process matches -> kill', decideStop(rec, 9346, 'dw-perf-ff', mainInfo).action === 'kill');
check('decide: dead pid -> gone', decideStop(rec, 9346, 'dw-perf-ff', null).action === 'gone');
check('decide: pid reused by the owner Firefox -> refuse', decideStop(rec, 9346, 'dw-perf-ff', { commandLine: OWNER_CL, parentPid: 1, parentCommandLine: null }).action === 'refuse');
check('decide: other profile -> refuse', decideStop(rec, 9346, 'dw-perf-ff', { ...mainInfo, commandLine: LAB_CL.replace('dw-perf-ff', 'other') }).action === 'refuse');
check('decide: other port -> refuse', decideStop(rec, 9346, 'dw-perf-ff', { ...mainInfo, commandLine: LAB_CL.replace('9346', '9999') }).action === 'refuse');
check('decide: the lab child (parent names the lab) -> refuse', decideStop(rec, 9346, 'dw-perf-ff', { commandLine: LAB_CL, parentPid: 4000, parentCommandLine: LAB_CL }).action === 'refuse');
check('decide: record for another port -> refuse', decideStop({ ...rec, port: 9350 }, 9346, 'dw-perf-ff', mainInfo).action === 'refuse');
check('decide: record profile differs from --profile -> refuse', decideStop(rec, 9346, 'zzz', mainInfo).action === 'refuse');
check('decide: = form of the flags is read too', decideStop(rec, 9346, 'dw-perf-ff', { ...mainInfo, commandLine: `firefox.exe --profile="${PROFILE}" --remote-debugging-port=9346` }).action === 'kill');
check('decide: profile name as a prefix of another folder is not a match', decideStop(rec, 9346, 'dw-perf-ff', { ...mainInfo, commandLine: LAB_CL.replace(PROFILE, PROFILE + '2') }).action === 'refuse');

// --- taskkill never /T, and the PowerShell scripts
check('both PowerShell scripts stop on error (a CIM failure must not read as ABSENT)', procInfoScript(7).startsWith("$ErrorActionPreference = 'Stop'") && verifyKillScript(7, 9346, PROFILE).startsWith("$ErrorActionPreference = 'Stop'"));
check('taskkill: PID + /F, never /T', taskkillArgs(4242).join(' ') === '/PID 4242 /F');
const vk = verifyKillScript(4242, 9346, PROFILE);
check('verify+kill script: one run checks port, profile, parent, then taskkill /PID n /F (no /T)', vk.includes('taskkill.exe /PID 4242 /F') && !/\/T\b/.test(vk) && vk.includes('Get-LabProc 4242;') && vk.includes('$port = 9346') && vk.includes('perf-lab-ff') && vk.indexOf('MISMATCH') < vk.indexOf('taskkill'), vk);
check('procInfoScript: numeric pid only, ABSENT sentinel', procInfoScript(77).includes('Get-LabProc 77;') && procInfoScript(77).includes("'ABSENT'") && throws(() => procInfoScript(NaN)) && throws(() => verifyKillScript(1, 9346.5, PROFILE)));
check('both scripts read a pid through CIM first and then without it (the alt PC denies CIM)', [procInfoScript(7), verifyKillScript(7, 9346, PROFILE)].every((x) => x.indexOf('Get-CimInstance') > 0 && x.indexOf('NtQueryInformationProcess') > x.indexOf('Get-CimInstance') && x.includes('Get-LabProc 7;')));
check('verify+kill script: a refused taskkill is not read as KILLED, Stop-Process ends that one pid', /taskkill\.exe \/PID 7 \/F \| Out-Null; if \(\$LASTEXITCODE -ne 0\) \{ Stop-Process -Id 7 -Force \}; 'KILLED'/.test(verifyKillScript(7, 9346, PROFILE)));
check('verify script escapes an apostrophe in the profile path', verifyKillScript(5, 9346, "C:\\Users\\O'Neil\\perf-lab-ff\\x").includes("O''Neil"));
check('decide: lab main process with a null parent (parent already exited) -> kill', decideStop(rec0(), 9346, 'dw-perf-ff', { commandLine: LAB_CL, parentPid: 1, parentCommandLine: null }).action === 'kill');
function rec0(): FirefoxRecord { return { pid: 4242, port: 9346, profileWin: PROFILE, commandLine: LAB_CL, startedAt: '' }; }

// --- flows with a fake machine
interface World { clock: number; statusCost: number; unknown: boolean; writeFails: boolean; swapAfterClose: boolean; procCalls: number; answers: BidiStatus | null; procs: Map<number, ProcInfo>; record: FirefoxRecord | null; launched: string[][]; killed: number[]; closed: number; closeKills: boolean; launchDies: boolean; userJs: string[]; nextPid: number; log: string[] }
function fake(w: World): FirefoxDeps {
  return {
    status: async () => { w.clock += w.statusCost; return w.answers; },
    closeBrowser: async () => { w.closed++; if (w.swapAfterClose) w.procs.set(4242, { commandLine: OWNER_CL, parentPid: 1, parentCommandLine: null }); else if (w.closeKills) { for (const k of [...w.procs.keys()]) w.procs.delete(k); w.answers = null; } },
    userProfile: () => HOME,
    exeExists: () => true,
    prepareProfile: (_p, _d, js) => { w.userJs.push(js); },
    launch: (_exe, args) => {
      w.launched.push(args);
      const pid = w.nextPid++;
      if (!w.launchDies) { w.procs.set(pid, { commandLine: `"firefox.exe" ${args.join(' ')} `, parentPid: 100, parentCommandLine: 'explorer.exe' }); w.answers = { ready: true, message: '' }; }
      return pid;
    },
    processInfo: (pid) => { w.procCalls++; w.clock += 1500; return w.unknown ? 'unknown' : (w.procs.get(pid) ?? null); },
    killVerified: (pid, port, profileWin) => {
      const i = w.procs.get(pid) ?? null;
      if (i === null) return 'absent';
      if (decideStop({ pid, port, profileWin, commandLine: '', startedAt: '' }, port, 'dw-perf-ff', i).action !== 'kill') return 'mismatch';
      w.killed.push(pid); w.procs.delete(pid); w.answers = null; return 'killed';
    },
    now: () => w.clock,
    readRecord: () => w.record,
    writeRecord: (r) => { if (w.writeFails) throw new Error('disk full'); w.record = r; },
    removeRecord: () => { w.record = null; },
    sleep: async (ms) => { w.clock += ms; },
    log: (l) => { w.log.push(l); },
  };
}
const world = (over: Partial<World> = {}): World => ({ clock: 0, statusCost: 0, unknown: false, writeFails: false, swapAfterClose: false, procCalls: 0, answers: null, procs: new Map(), record: null, launched: [], killed: [], closed: 0, closeKills: true, launchDies: false, userJs: [], nextPid: 5000, log: [], ...over });
const O = parseFirefoxArgs(['start', '--wait-s', '4']);

async function flows(): Promise<void> {
  // start: happy path
  let w = world();
  let r = await startFirefox(O, fake(w));
  check('start: up, exit 0', r.code === 0 && r.pid === 5000, JSON.stringify(r));
  check('start: launch line + user.js written + record kept', w.launched.length === 1 && w.launched[0]!.includes('9346') && w.userJs[0]!.includes('media.volume_scale') && w.record?.pid === 5000 && w.record.profileWin === PROFILE);
  check('start: the record holds the command line', (w.record?.commandLine ?? '').includes('--remote-debugging-port 9346'));

  // start: port busy and free
  w = world({ answers: { ready: true, message: '' } });
  r = await startFirefox(O, fake(w));
  check('start: port busy (free session) -> 10, nothing started or written', r.code === 10 && w.launched.length === 0 && w.userJs.length === 0 && w.record === null && !r.stuck);

  // start: stuck session reported
  w = world({ answers: { ready: false, message: 'Session already started' } });
  r = await startFirefox(O, fake(w));
  check('start: stuck session -> 10, flagged stuck, says restart, nothing started', r.code === 10 && r.stuck === true && /restart/.test(r.message) && w.launched.length === 0, r.message);

  // start: second Firefox on a locked profile dies silently -> exit 3, not a hang
  w = world({ launchDies: true });
  r = await startFirefox(O, fake(w));
  check('start: launched process dies -> exit 3 and the record is removed', r.code === 3 && w.record === null, JSON.stringify(r));

  // start: alive but never answers -> exit 3 after the timeout, record kept for stop
  w = world();
  const d = fake(w);
  d.launch = (_e, args) => { const pid = w.nextPid++; w.procs.set(pid, { commandLine: `"firefox.exe" ${args.join(' ')} `, parentPid: 1, parentCommandLine: null }); return pid; };
  r = await startFirefox(O, d);
  check('start: never answers -> exit 3, record kept', r.code === 3 && w.record !== null && /did not answer/.test(r.message));

  // stop: graceful
  const labProc: ProcInfo = { commandLine: LAB_CL, parentPid: 100, parentCommandLine: 'explorer.exe' };
  w = world({ answers: { ready: true, message: '' }, record: rec, procs: new Map([[4242, labProc]]) });
  r = await stopFirefox(9346, 'dw-perf-ff', fake(w));
  check('stop: browser.close first, no kill, record removed', r.code === 0 && w.closed === 1 && w.killed.length === 0 && w.record === null, JSON.stringify(r));

  // stop: browser.close does not end it -> verified kill
  w = world({ answers: { ready: true, message: '' }, record: rec, procs: new Map([[4242, labProc]]), closeKills: false });
  r = await stopFirefox(9346, 'dw-perf-ff', fake(w));
  check('stop: close ignored -> taskkill of the recorded pid only', r.code === 0 && w.killed.join() === '4242' && w.record === null, JSON.stringify(r));

  // stop: stuck session -> straight to the verified kill (no session can be made)
  w = world({ answers: { ready: false, message: 'Session already started' }, record: rec, procs: new Map([[4242, labProc]]) });
  r = await stopFirefox(9346, 'dw-perf-ff', fake(w));
  check('stop: stuck session -> no browser.close, verified kill', r.code === 0 && w.closed === 0 && w.killed.join() === '4242', JSON.stringify(r));

  // stop: command line mismatch (pid reused by the owner's Firefox)
  w = world({ answers: { ready: true, message: '' }, record: rec, procs: new Map([[4242, { commandLine: OWNER_CL, parentPid: 1, parentCommandLine: null }]]) });
  r = await stopFirefox(9346, 'dw-perf-ff', fake(w));
  check('stop: mismatch -> exit 10, nothing closed or killed, record kept', r.code === 10 && w.closed === 0 && w.killed.length === 0 && w.record !== null && /nothing was closed or killed/.test(r.message));

  // stop: recorded pid is the lab child
  w = world({ answers: { ready: true, message: '' }, record: rec, procs: new Map([[4242, { commandLine: LAB_CL, parentPid: 4000, parentCommandLine: LAB_CL }]]) });
  r = await stopFirefox(9346, 'dw-perf-ff', fake(w));
  check('stop: recorded pid is the child -> exit 10, no kill', r.code === 10 && w.killed.length === 0 && w.closed === 0);

  // stop: dead pid, port quiet -> already stopped
  w = world({ record: rec });
  r = await stopFirefox(9346, 'dw-perf-ff', fake(w));
  check('stop: dead pid, quiet port -> exit 0, record removed', r.code === 0 && w.record === null && w.killed.length === 0);

  // stop: dead pid but something else answers
  w = world({ record: rec, answers: { ready: true, message: '' } });
  r = await stopFirefox(9346, 'dw-perf-ff', fake(w));
  check('stop: dead pid but the port answers -> exit 10, nothing closed', r.code === 10 && w.closed === 0 && w.killed.length === 0);

  // stop: no record, port answers
  w = world({ answers: { ready: true, message: '' } });
  r = await stopFirefox(9346, 'dw-perf-ff', fake(w));
  check('stop: no record, port answers -> exit 10, nothing closed', r.code === 10 && w.closed === 0 && w.killed.length === 0);

  // stop: no record, quiet port
  r = await stopFirefox(9346, 'dw-perf-ff', fake(world()));
  check('stop: no record, quiet port -> exit 0', r.code === 0);

  // stop: kill that does not take -> exit 3
  w = world({ answers: { ready: true, message: '' }, record: rec, procs: new Map([[4242, labProc]]), closeKills: false });
  const stubborn = fake(w);
  stubborn.killVerified = (pid) => { w.killed.push(pid); return 'killed'; };
  r = await stopFirefox(9346, 'dw-perf-ff', stubborn);
  check('stop: pid survives taskkill -> exit 3', r.code === 3);

    // F1: the process changes between the first check and the kill (pid reused by the owner Firefox during the close wait)
  w = world({ answers: { ready: true, message: '' }, record: rec, procs: new Map([[4242, labProc]]), closeKills: false, swapAfterClose: true });
  r = await stopFirefox(9346, 'dw-perf-ff', fake(w));
  check('stop: pid reused during the close wait -> no kill, record dropped as stale', w.killed.length === 0 && r.code !== 3 && w.procs.get(4242)?.commandLine === OWNER_CL, JSON.stringify(r));
  // F1: command line changes between the decision and the fresh re-read right before the kill
  w = world({ answers: { ready: false, message: 'x' }, record: rec, procs: new Map([[4242, labProc]]) });
  const flip = fake(w);
  let reads = 0;
  flip.processInfo = () => (++reads <= 1 ? labProc : { commandLine: OWNER_CL, parentPid: 1, parentCommandLine: null });
  r = await stopFirefox(9346, 'dw-perf-ff', flip);
  check('stop: command line changes before the kill -> exit 10, nothing killed', r.code === 10 && w.killed.length === 0, JSON.stringify(r));
  // F1: the in-PowerShell verify says mismatch at the instant of the kill
  w = world({ answers: { ready: false, message: 'x' }, record: rec, procs: new Map([[4242, labProc]]) });
  const late = fake(w);
  late.killVerified = () => 'mismatch';
  r = await stopFirefox(9346, 'dw-perf-ff', late);
  check('stop: killVerified mismatch -> exit 10, record kept', r.code === 10 && w.record !== null);
  // F5: record profile differs from the computed lab path
  w = world({ answers: { ready: true, message: '' }, record: { ...rec, profileWin: 'C:\\Users\\jdoe\\Elsewhere\\dw-perf-ff' }, procs: new Map([[4242, { ...labProc, commandLine: LAB_CL.replace(PROFILE, 'C:\\Users\\jdoe\\Elsewhere\\dw-perf-ff') }]]) });
  r = await stopFirefox(9346, 'dw-perf-ff', fake(w));
  check('stop: record path is not the computed lab path -> exit 10, no kill', r.code === 10 && w.killed.length === 0 && w.closed === 0, JSON.stringify(r));
  // R1-adjacent: the fresh re-read right before the kill is unreadable -> exit 3, no kill, record kept
  w = world({ answers: { ready: false, message: 'x' }, record: rec, procs: new Map([[4242, labProc]]) });
  const dark = fake(w);
  let rd = 0;
  dark.processInfo = () => (++rd <= 1 ? labProc : 'unknown');
  r = await stopFirefox(9346, 'dw-perf-ff', dark);
  check('stop: process table unreadable right before the kill -> exit 3, no kill, record kept', r.code === 3 && w.killed.length === 0 && w.record !== null, JSON.stringify(r));
  // stop-side non-ASCII user folder
  w = world({ answers: { ready: true, message: '' }, record: rec, procs: new Map([[4242, labProc]]) });
  const na = fake(w); na.userProfile = () => 'C:\\Users\\j\u00f6e';
  r = await stopFirefox(9346, 'dw-perf-ff', na);
  check('stop: non-ASCII user profile -> exit 3, nothing closed or killed, record kept', r.code === 3 && w.closed === 0 && w.killed.length === 0 && w.record !== null, JSON.stringify(r));
  // F3: process table unreadable
  w = world({ record: rec, unknown: true, answers: { ready: true, message: '' } });
  r = await stopFirefox(9346, 'dw-perf-ff', fake(w));
  check('stop: process table unreadable -> exit 3, record kept, nothing closed or killed', r.code === 3 && w.record !== null && w.closed === 0 && w.killed.length === 0, JSON.stringify(r));
  w = world({ record: rec, unknown: true });
  r = await stopFirefox(9346, 'dw-perf-ff', fake(w));
  check('stop: unreadable and port quiet is NOT "already stopped"', r.code === 3 && w.record !== null);
  w = world({ unknown: true, record: rec });
  r = await startFirefox(O, fake(w));
  check('start: record exists and the process table is unreadable -> exit 3, nothing launched, record kept', r.code === 3 && w.launched.length === 0 && w.record !== null);
  w = world({ unknown: true });
  const unk = fake(w);
  unk.launch = () => w.nextPid++;
  const waitU = await startFirefox(O, unk);
  check('start: unreadable table while waiting never removes the record', waitU.code === 3 && w.record !== null && /did not answer/.test(waitU.message), JSON.stringify(waitU));
  // F2: a live record is never overwritten
  w = world();
  const slow = fake(w);
  slow.launch = (_e, args) => { const pid = w.nextPid++; w.launched.push(args); w.procs.set(pid, { commandLine: `"firefox.exe" ${args.join(' ')} `, parentPid: 1, parentCommandLine: 'explorer.exe' }); return pid; };
  r = await startFirefox(O, slow);
  const first = w.record?.pid;
  const r2 = await startFirefox(O, slow);
  check('start: first start times out, second start refuses (exit 10), one launch, record still names the first pid', r.code === 3 && r2.code === 10 && w.launched.length === 1 && w.record?.pid === first && /still alive/.test(r2.message), JSON.stringify([r, r2]));
  w = world({ record: rec });
  r = await startFirefox(O, fake(w));
  check('start: a dead-pid record is replaced', r.code === 0 && w.record?.pid === 5000);
  w = world({ record: rec, procs: new Map([[4242, { commandLine: OWNER_CL, parentPid: 1, parentCommandLine: null }]]) });
  r = await startFirefox(O, fake(w));
  check('start: a record whose pid now belongs to another process is stale and replaced', r.code === 0 && w.record?.pid === 5000 && w.killed.length === 0);
  // F2: early death only removes its own record
  w = world({ launchDies: true });
  const racy = fake(w);
  const origStatus = racy.status;
  racy.status = async (p) => { w.record = { ...rec, pid: 777 }; return origStatus(p); };
  r = await startFirefox(O, racy);
  check('start: early death leaves a record that names another pid alone', r.code === 3 && w.record?.pid === 777);
  // F4: wall-clock deadline
  w = world({ statusCost: 4000 });
  const wd = fake(w);
  wd.launch = (_e, args) => { const pid = w.nextPid++; w.procs.set(pid, { commandLine: `"firefox.exe" ${args.join(' ')} `, parentPid: 1, parentCommandLine: null }); return pid; };
  r = await startFirefox(parseFirefoxArgs(['start', '--wait-s', '10']), wd);
  check('start: --wait-s is wall-clock (slow probes do not stretch it)', r.code === 3 && w.clock >= 10_000 && w.clock <= 10_000 + 2000 + 4000 + 1500 * 2 + 2000, `clock=${w.clock}`);
  // F5: record write failure kills the just-launched pid
  w = world({ writeFails: true });
  r = await startFirefox(O, fake(w));
  check('start: record write fails -> exit 2 and the launched pid is ended', r.code === 2 && w.killed.join() === '5000' && /ended/.test(r.message), JSON.stringify(r));
  // F5: reserved and non-ASCII
  for (const bad of ['con', 'NUL', 'aux', 'prn', 'com1', 'lpt9', 'con.txt', 'x.', 'x ']) check(`--profile ${JSON.stringify(bad)} is refused (reserved Windows name, trailing dot or space)`, throws(() => parseFirefoxArgs(['start', '--profile', bad])));
check('--profile names that merely contain a device name are fine', parseFirefoxArgs(['start', '--profile', 'console']).profile === 'console' && parseFirefoxArgs(['start', '--profile', 'com10']).profile === 'com10');
check('--profile downloads is reserved', throws(() => parseFirefoxArgs(['start', '--profile', 'Downloads'])));
  const nonAscii = fake(world()); nonAscii.userProfile = () => 'C:\\Users\\j\u00f6e';
  check('start: non-ASCII user profile -> exit 2', (await startFirefox(O, nonAscii)).code === 2);

  // main(): restart ends a stuck browser then starts a new one
  w = world({ answers: { ready: false, message: 'Session already started' }, record: rec, procs: new Map([[4242, labProc]]) });
  const out: string[] = [];
  const log = console.log; console.log = (l: string) => { out.push(l); };
  const code = await main(['restart', '--wait-s', '4'], fake(w));
  console.log = log;
  check('restart: stuck browser killed, a new one started and recorded', code === 0 && w.killed.join() === '4242' && w.launched.length === 1 && out[0] === 'PID=5000' && w.record?.pid === 5000, `${code} ${out.join('|')}`);

  // main(): restart refuses to start over a Firefox it cannot prove is its own
  w = world({ answers: { ready: false, message: 'x' }, record: rec, procs: new Map([[4242, { commandLine: OWNER_CL, parentPid: 1, parentCommandLine: null }]]) });
  check('restart: unverifiable Firefox -> exit 10, nothing launched', (await main(['restart'], fake(w))) === 10 && w.launched.length === 0 && w.killed.length === 0);

  // main(): exit codes
  const quiet = console.error; console.error = () => {};
  const usage = await main(['start', '--bogus'], fake(world()));
  console.error = quiet;
  check('main: bad arguments -> exit 64', usage === 64);
}

flows().then(() => {
  if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
  console.log('all checks passed');
}, (e) => { console.error(e); process.exit(1); });
