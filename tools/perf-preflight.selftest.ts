/**
 * Self-test for tools/lib/perf-preflight.ts (stubbed commands; touches no process, socket or Windows API except the temp lock paths it makes).
 * Usage: npx tsx tools/perf-preflight.selftest.ts   (exit 1 on a failed check)
 *
 * FIXTURES are copied byte-for-byte from the real commands run on this machine (WSL2, 2026-12-04): powershell.exe printed "135.625\r\n",
 * tasklist.exe printed the CRLF table below (and the INFO line when nothing matches), `ss -ltn` printed the header plus LISTEN rows,
 * and the bridge `health` reply was {"bridge":"ok","ace":"unknown","sessions":1}. Failure fixtures are the real failure output too:
 * `tasklist.exe /FI "BADFILTER eq x"` exits 1 printing "ERROR: The search filter cannot be recognized.", `ss --bogus` exits 255 with empty stdout,
 * and Get-NetTCPConnection prints one port per line ("135\r\n139\r\n..."), the session query (verified form: active console id, explorer CSV, own id) "1\r\n1\r\n1\r\n". Only numbers and ports are varied per case.
 *
 * Mutation mode: PERF_PREFLIGHT_MUTANT=no-idle runs the same checks with the idle check disabled (idleMinSecs 0), which MUST exit nonzero.
 * The normal run spawns itself with the mutant and requires that, so the idle guard cannot rot silently.
 */
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { WebSocketServer } from 'ws';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  IDLE_MIN_SECS, makeHealthProbe, runLive, parseAcclientCount, parseListeningPorts, preflight, withLiveLock, type HealthProbe, type LockOpts, type PreflightOpts, type RunResult, type Runner,
} from './lib/perf-preflight.ts';

setTimeout(() => { console.error('selftest watchdog: still running after 60 s'); process.exit(1); }, 60_000).unref();
const MUTANT = process.env.PERF_PREFLIGHT_MUTANT ?? '';
if (MUTANT && MUTANT !== 'no-idle') { console.error(`unknown PERF_PREFLIGHT_MUTANT ${MUTANT}`); process.exit(2); }

let fail = 0;
const check = (name: string, ok: boolean, detail = '') => { if (!ok) { fail++; console.error(`FAIL ${name} ${detail}`); } else console.log(`ok   ${name} ${detail}`); };

const SS_QUIET = 'State  Recv-Q Send-Q  Local Address:Port Peer Address:Port\nLISTEN 0      511         127.0.0.1:7717      0.0.0.0:*   \nLISTEN 0      1000   10.255.255.254:53        0.0.0.0:*   \n';
const SS_VITE = `${SS_QUIET}LISTEN 0      511         127.0.0.1:3215      0.0.0.0:*   \n`;
const TASKLIST_NONE = 'INFO: No tasks are running which match the specified criteria.\r\n';
const TASKLIST_TWO = '\r\nImage Name                     PID Session Name        Session#    Mem Usage\r\n========================= ======== ================ =========== ============\r\nacclient.exe                 15356 Console                    1    235,200 K\r\nacclient.exe                 30184 Console                    1    293,304 K\r\n';
const TASKLIST_ERR = 'ERROR: The search filter cannot be recognized.\r\n';
const WIN_PORTS = '135\r\n139\r\n443\r\n445\r\n3306\r\n5040\r\n';
const idleOut = (s: number) => `${s}\r\n`;

type Out = string | RunResult;
interface Env { idle: number | string; tasklist: Out; ss: Out; winPorts?: Out; session?: Out; health: number | 'down' | 'hang' | 'throw'; cpu?: string }
const ok: Env = { idle: 5000.625, tasklist: TASKLIST_NONE, ss: SS_QUIET, health: 1 };
const res = (o: Out | undefined, dflt: string): RunResult => (o === undefined ? { code: 0, stdout: dflt } : typeof o === 'string' ? { code: 0, stdout: o } : o);
function opts(e: Env, extra: PreflightOpts & LockOpts = {}): PreflightOpts & LockOpts {
  const run: Runner = async (cmd, args) => {
    if (cmd === 'powershell.exe') {
      const ps = args[2]!;
      if (ps.includes('GetLastInputInfo')) return { code: 0, stdout: typeof e.idle === 'number' ? idleOut(e.idle) : e.idle };
      if (ps.includes('Get-NetTCPConnection')) return res(e.winPorts, WIN_PORTS);
      if (ps.includes('SessionId')) return res(e.session, '1\r\n1\r\n1\r\n');
      return { code: 0, stdout: e.cpu ?? '19\r\n' };
    }
    if (cmd === 'tasklist.exe') return res(e.tasklist, '');
    if (cmd === 'ss') return res(e.ss, '');
    throw new Error(`unexpected command ${cmd}`);
  };
  const health: HealthProbe = async () => {
    if (e.health === 'hang') return new Promise<never>(() => undefined);
    if (e.health === 'throw') throw new Error('bad reply');
    return e.health;
  };
  return { run, health, timeoutMs: 300, idleMinSecs: MUTANT === 'no-idle' ? 0 : undefined, ...extra };
}

async function main(): Promise<void> {
  // Parsers on the real formats.
  check('parseListeningPorts real ss', JSON.stringify(parseListeningPorts(SS_VITE)) === '[7717,53,3215]');
  check('parseAcclientCount two', parseAcclientCount(TASKLIST_TWO) === 2);
  check('parseAcclientCount none', parseAcclientCount(TASKLIST_NONE) === 0);

  const clean = await preflight(opts(ok));
  check('clean machine is ok', clean.ok && clean.reasons.length === 0 && clean.errors.length === 0, JSON.stringify(clean.facts));
  check('facts carry idle, sessions, cpu', clean.facts.idleSecs === 5000.625 && clean.facts.otherSessions === 0 && clean.facts.windowsCpuPct === 19);

  const recent = await preflight(opts({ ...ok, idle: 60.25 }));
  check('recent input (idle 60 s) skips', !recent.ok && recent.reasons.some((r) => /Windows input 60 s ago/.test(r)), JSON.stringify(recent.reasons));
  const edge = await preflight(opts({ ...ok, idle: IDLE_MIN_SECS }));
  check('idle exactly at the limit is ok', edge.ok);
  const justUnder = await preflight(opts({ ...ok, idle: IDLE_MIN_SECS - 1 }));
  check('idle one second under the limit skips', !justUnder.ok);

  const other = await preflight(opts({ ...ok, health: 3 }));
  check('another bridge session skips', !other.ok && other.reasons.some((r) => /2 other bridge session/.test(r)) && other.facts.otherSessions === 2, JSON.stringify(other.reasons));
  const own = await preflight(opts({ ...ok, health: 3 }, { ownSessions: 2 }));
  check('our own sessions do not skip', own.ok, JSON.stringify(own.reasons));
  const down = await preflight(opts({ ...ok, health: 'down' }));
  check('bridge down is a fact, not a skip', down.ok && down.facts.bridgeSessions === 'down');

  const ac = await preflight(opts({ ...ok, tasklist: TASKLIST_TWO }));
  check('acclient.exe running skips', !ac.ok && ac.reasons.some((r) => /acclient\.exe is running \(2 processes\)/.test(r)), JSON.stringify(ac.reasons));

  // PERF_IGNORE_ACCLIENT=1 (set by the sim queue for an exclusive job the owner released with the `available` override) skips the acclient check and says so.
  const lines: string[] = [];
  const saved = process.env.PERF_IGNORE_ACCLIENT;
  try {
    delete process.env.PERF_IGNORE_ACCLIENT;
    const unset = await preflight(opts({ ...ok, tasklist: TASKLIST_TWO }, { log: (m: string) => lines.push(m) }));
    check('PERF_IGNORE_ACCLIENT unset: a running acclient.exe still skips, and nothing is logged about skipping', !unset.ok && unset.reasons.some((r) => /acclient\.exe is running/.test(r)) && !lines.some((l) => /acclient\.exe check skipped/.test(l)), JSON.stringify(unset.reasons));
    process.env.PERF_IGNORE_ACCLIENT = '1';
    lines.length = 0;
    const set = await preflight(opts({ ...ok, tasklist: TASKLIST_TWO }, { log: (m: string) => lines.push(m) }));
    check('PERF_IGNORE_ACCLIENT=1: a running acclient.exe does not skip, the check is reported as skipped, and tasklist is not asked', set.ok && set.facts.acclientProcesses === null && lines.some((l) => /acclient\.exe check skipped \(PERF_IGNORE_ACCLIENT=1\)/.test(l)), JSON.stringify({ reasons: set.reasons, lines }));
    const other = await preflight(opts({ ...ok, tasklist: TASKLIST_TWO, ss: SS_VITE }, { log: () => undefined }));
    check('PERF_IGNORE_ACCLIENT=1 lifts only the acclient check: a busy port still skips', !other.ok && other.reasons.some((r) => /3215/.test(r)), JSON.stringify(other.reasons));
    process.env.PERF_IGNORE_ACCLIENT = '0';
    const zero = await preflight(opts({ ...ok, tasklist: TASKLIST_TWO }, { log: () => undefined }));
    check('PERF_IGNORE_ACCLIENT=0 (any value but 1) does not skip the check', !zero.ok && zero.reasons.some((r) => /acclient\.exe is running/.test(r)), JSON.stringify(zero.reasons));
  } finally {
    if (saved === undefined) delete process.env.PERF_IGNORE_ACCLIENT; else process.env.PERF_IGNORE_ACCLIENT = saved;
  }

  const busy = await preflight(opts({ ...ok, ss: SS_VITE }));
  check('a busy port skips', !busy.ok && busy.reasons.some((r) => /3215/.test(r)) && JSON.stringify(busy.facts.busyPorts) === '[3215]', JSON.stringify(busy.reasons));

  // Failure of a probe must never read as clear (review 2026-12-04, finding 1).
  const tl = await preflight(opts({ ...ok, tasklist: { code: 1, stdout: TASKLIST_ERR } }));
  check('tasklist exit 1 is an error, not "no acclient"', !tl.ok && tl.errors.some((e) => /tasklist/.test(e)), JSON.stringify(tl.errors));
  const tl2 = await preflight(opts({ ...ok, tasklist: { code: 0, stdout: '' } }));
  check('tasklist empty output is an error', !tl2.ok && tl2.errors.some((e) => /unrecognised/.test(e)));
  const ssFail = await preflight(opts({ ...ok, ss: { code: 255, stdout: '' } }));
  check('ss exit 255 is an error', !ssFail.ok && ssFail.errors.some((e) => /ss -ltn exited 255/.test(e)), JSON.stringify(ssFail.errors));
  const ssEmpty = await preflight(opts({ ...ok, ss: { code: 0, stdout: '' } }));
  check('ss exit 0 with empty output is an error', !ssEmpty.ok && ssEmpty.errors.some((e) => /no State header/.test(e)));

  // Windows-side listeners (finding 2).
  const winBusy = await preflight(opts({ ...ok, winPorts: `${WIN_PORTS}9345\r\n` }));
  check('a Windows-side listener on 9345 skips', !winBusy.ok && winBusy.reasons.some((r) => /9345/.test(r)) && JSON.stringify(winBusy.facts.busyPorts) === '[9345]', JSON.stringify(winBusy.reasons));
  const both = await preflight(opts({ ...ok, ss: SS_VITE, winPorts: `${WIN_PORTS}9345\r\n` }));
  check('ss and Windows listeners are unioned', JSON.stringify(both.facts.busyPorts) === '[3215,9345]');
  const winFail = await preflight(opts({ ...ok, winPorts: { code: 1, stdout: 'Get-NetTCPConnection : Cannot process argument transformation on parameter \'State\'.\r\n' } }));
  check('a failed Windows port query is an error', !winFail.ok && winFail.errors.some((e) => /Get-NetTCPConnection/.test(e)));

  // GetLastInputInfo failure and the session guard (finding 3).
  const neg = await preflight(opts({ ...ok, idle: '-1\r\n' }));
  check('idle -1 (GetLastInputInfo failed) is an error, never clear', !neg.ok && neg.errors.some((e) => /GetLastInputInfo failed/.test(e)) && neg.facts.idleSecs === null);
  const sess = await preflight(opts({ ...ok, session: '1\r\n1\r\n2\r\n' }));
  check('PowerShell in another session than the active console is an error, ids reported', !sess.ok && sess.errors.some((e) => /session 2 is not the active console session 1/.test(e)) && sess.facts.psSession === 2 && sess.facts.interactiveSession === 1, JSON.stringify(sess.errors));
  const multi = await preflight(opts({ ...ok, session: '1\r\n1,2\r\n1\r\n' }));
  check('explorer in two sessions is an error', !multi.ok && multi.errors.some((e) => /2 sessions \(1,2\)/.test(e)), JSON.stringify(multi.errors));
  const staleExp = await preflight(opts({ ...ok, session: '1\r\n2\r\n1\r\n' }));
  check('explorer only in a non-active session is an error', !staleExp.ok && staleExp.errors.some((e) => /explorer\.exe session 2/.test(e)));
  const junk = await preflight(opts({ ...ok, session: '1\r\n' }));
  check('a short session reply is an error', !junk.ok && junk.errors.some((e) => /unparseable/.test(e)));
  check('active 1, ps 1, explorers 1 is ok and recorded', clean.ok && clean.facts.psSession === 1 && clean.facts.interactiveSession === 1);

  const loaded = await preflight(opts({ ...ok, cpu: '97\r\n' }));
  check('Windows CPU load is a fact, never a skip', loaded.ok && loaded.facts.windowsCpuPct === 97);

  const t0 = Date.now();
  const hung = await preflight(opts({ ...ok, health: 'hang' }));
  check('a hung health socket becomes a reported error, not a hang', !hung.ok && hung.errors.some((e) => /bridge health timed out/.test(e)) && Date.now() - t0 < 3000, `${Date.now() - t0} ms ${JSON.stringify(hung.errors)}`);
  const bad = await preflight(opts({ ...ok, idle: 'garbage' }));
  check('unparseable idle output is an error (unknown is not green)', !bad.ok && bad.errors.some((e) => /unparseable/.test(e)));
  const mixed = await preflight(opts({ ...ok, health: 'hang', tasklist: TASKLIST_TWO }));
  check('an error does not hide another check\'s skip reason', mixed.reasons.length === 1 && mixed.errors.length === 1);

  // The real health probe against a local ws server (finding 6): the real reply is the fixture.
  const REAL_HEALTH = '{"bridge":"ok","ace":"unknown","sessions":1}';
  const serve = async (onMsg: (ws: import('ws').WebSocket) => void) => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    wss.on('connection', (ws) => ws.on('message', () => onMsg(ws)));
    const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}`;
    return { url, close: () => { for (const c of wss.clients) c.terminate(); wss.close(); } };
  };
  const probeOf = async (onMsg: (ws: import('ws').WebSocket) => void, ms: number) => {
    const srv = await serve(onMsg);
    try { return await makeHealthProbe(srv.url)(ms).then((v) => ({ v }), (e: Error) => ({ err: e.message })); } finally { srv.close(); }
  };
  const good = await probeOf((ws) => ws.send(REAL_HEALTH), 2000);
  check('health probe: the real reply gives sessions 1', 'v' in good && good.v === 1, JSON.stringify(good));
  const noSessions = await probeOf((ws) => ws.send('{"bridge":"ok","ace":"unknown"}'), 2000);
  check('health probe: a reply without "sessions" is an error', 'err' in noSessions && /unusable/.test(noSessions.err), JSON.stringify(noSessions));
  const silent = await probeOf(() => undefined, 400);
  check('health probe: a silent server times out with an error', 'err' in silent && /timed out/.test(silent.err), JSON.stringify(silent));
  const closes = await probeOf((ws) => ws.close(), 2000);
  check('health probe: a close without a reply is an error', 'err' in closes && /closed without/.test(closes.err), JSON.stringify(closes));
  const freePort = await new Promise<number>((res2) => { const s2 = createServer(); s2.listen(0, '127.0.0.1', () => { const p = (s2.address() as { port: number }).port; s2.close(() => res2(p)); }); });
  const refused = await makeHealthProbe(`ws://127.0.0.1:${freePort}`)(2000).then((v) => ({ v }), (e: Error) => ({ err: e.message }));
  check('health probe: a closed port is "down"', 'v' in refused && refused.v === 'down', JSON.stringify(refused));

  // runLive: lock first, then preflight (review 2026-12-04, finding B).
  const dir0 = mkdtempSync(join(tmpdir(), 'pf-selftest-live-'));
  const lo0 = { flockFile: join(dir0, 'live.lock'), vitestLockDir: join(dir0, 'vitest.lock'), waitSecs: 1 };
  try {
    let heldAtPreflight: boolean | null = null;
    const o0 = opts(ok, lo0);
    const inner0 = o0.health!;
    o0.health = async (ms) => { heldAtPreflight = existsSync(join(lo0.vitestLockDir, 'owner.json')); return inner0(ms); };
    let ran = false;
    const code = await runLive(async () => { ran = true; return 0; }, o0);
    check('runLive: the lock is held when preflight runs', heldAtPreflight === true);
    check('runLive: a clean preflight runs fn and returns its code', ran && code === 0 && !existsSync(lo0.vitestLockDir));
    const skip = await runLive(async () => 0, opts({ ...ok, tasklist: TASKLIST_TWO }, lo0));
    check('runLive: a skip returns 10 without running fn', skip === 10);
    const err = await runLive(async () => 0, opts({ ...ok, ss: { code: 255, stdout: '' } }, lo0));
    check('runLive: an error returns 2', err === 2);
    let gotIdle: number | null = null;
    await runLive(async (pf) => { gotIdle = pf.facts.idleSecs; return 0; }, opts(ok, lo0));
    check('runLive: fn receives the clean preflight result (its facts)', gotIdle !== null, String(gotIdle));
    check('runLive: the lock is free afterwards', !existsSync(lo0.vitestLockDir));
  } finally { rmSync(dir0, { recursive: true, force: true }); }

  // withLiveLock on temp paths (never the real locks).
  const dir = mkdtempSync(join(tmpdir(), 'pf-selftest-'));
  const lo = { flockFile: join(dir, 'live.lock'), vitestLockDir: join(dir, 'vitest.lock'), waitSecs: 1 };
  try {
    const before = process.env.AC_ACCOUNT_WAIT;
    let inner: { wait: string | undefined; vitest: boolean; secondFailed: boolean } | null = null;
    await withLiveLock(async () => {
      let secondFailed = false;
      try { await withLiveLock(async () => undefined, lo); } catch { secondFailed = true; }
      inner = { wait: process.env.AC_ACCOUNT_WAIT, vitest: existsSync(join(lo.vitestLockDir, 'owner.json')), secondFailed };
    }, lo);
    const i = inner as unknown as { wait: string | undefined; vitest: boolean; secondFailed: boolean };
    check('lock: AC_ACCOUNT_WAIT=600 inside', i.wait === '600');
    check('lock: vitest lock held inside', i.vitest);
    check('lock: a second holder is refused while held', i.secondFailed);
    check('lock: vitest lock released after', !existsSync(lo.vitestLockDir));
    check('lock: AC_ACCOUNT_WAIT restored after', process.env.AC_ACCOUNT_WAIT === before);
    let reacquired = false;
    await withLiveLock(async () => { reacquired = true; }, lo);
    check('lock: free again after release', reacquired);
    let threw = false;
    try { await withLiveLock(async () => { throw new Error('boom'); }, lo); } catch { threw = true; }
    let again = false;
    await withLiveLock(async () => { again = true; }, lo);
    check('lock: released when the callback throws', threw && again && !existsSync(lo.vitestLockDir));
  } finally { rmSync(dir, { recursive: true, force: true }); }

  if (!MUTANT) {
    const r = spawnSync('npx', ['tsx', process.argv[1]!], { encoding: 'utf8', timeout: 45_000, env: { ...process.env, PERF_PREFLIGHT_MUTANT: 'no-idle' } });
    check('mutant no-idle makes the selftest fail', r.status === 1 && /FAIL recent input/.test(r.stderr), `status ${r.status}`);
  }
}

main().then(() => {
  if (fail) { console.error(`${fail} check(s) failed`); process.exit(1); }
  console.log('perf-preflight selftest passed');
}, (e) => { console.error(e); process.exit(1); });
