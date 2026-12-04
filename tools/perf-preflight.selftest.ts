/**
 * Self-test for tools/lib/perf-preflight.ts (stubbed commands; touches no process, socket or Windows API except the temp lock paths it makes).
 * Usage: npx tsx tools/perf-preflight.selftest.ts   (exit 1 on a failed check)
 *
 * FIXTURES are copied byte-for-byte from the real commands run on this machine (WSL2, 2026-12-04): powershell.exe printed "135.625\r\n",
 * tasklist.exe printed the CRLF table below (and the INFO line when nothing matches), `ss -ltn` printed the header plus LISTEN rows,
 * and the bridge `health` reply was {"bridge":"ok","ace":"unknown","sessions":1}. Only the numbers and the ports are varied per case.
 *
 * Mutation mode: PERF_PREFLIGHT_MUTANT=no-idle runs the same checks with the idle check disabled (idleMinSecs 0), which MUST exit nonzero.
 * The normal run spawns itself with the mutant and requires that, so the idle guard cannot rot silently.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  IDLE_MIN_SECS, parseAcclientCount, parseListeningPorts, preflight, withLiveLock, type HealthProbe, type PreflightOpts, type Runner,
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
const idleOut = (s: number) => `${s}\r\n`;

interface Env { idle: number | string; tasklist: string; ss: string; health: number | 'down' | 'hang' | 'throw'; cpu?: string }
const ok: Env = { idle: 5000.625, tasklist: TASKLIST_NONE, ss: SS_QUIET, health: 1 };
function opts(e: Env, extra: PreflightOpts = {}): PreflightOpts {
  const run: Runner = async (cmd, args) => {
    if (cmd === 'powershell.exe') return { code: 0, stdout: args[2]!.includes('GetLastInputInfo') ? (typeof e.idle === 'number' ? idleOut(e.idle) : e.idle) : (e.cpu ?? '19\r\n') };
    if (cmd === 'tasklist.exe') return { code: 0, stdout: e.tasklist };
    if (cmd === 'ss') return { code: 0, stdout: e.ss };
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

  const busy = await preflight(opts({ ...ok, ss: SS_VITE }));
  check('a busy port skips', !busy.ok && busy.reasons.some((r) => /3215/.test(r)) && JSON.stringify(busy.facts.busyPorts) === '[3215]', JSON.stringify(busy.reasons));

  const loaded = await preflight(opts({ ...ok, cpu: '97\r\n' }));
  check('Windows CPU load is a fact, never a skip', loaded.ok && loaded.facts.windowsCpuPct === 97);

  const t0 = Date.now();
  const hung = await preflight(opts({ ...ok, health: 'hang' }));
  check('a hung health socket becomes a reported error, not a hang', !hung.ok && hung.errors.some((e) => /bridge health timed out/.test(e)) && Date.now() - t0 < 3000, `${Date.now() - t0} ms ${JSON.stringify(hung.errors)}`);
  const bad = await preflight(opts({ ...ok, idle: 'garbage' }));
  check('unparseable idle output is an error (unknown is not green)', !bad.ok && bad.errors.some((e) => /unparseable/.test(e)));
  const both = await preflight(opts({ ...ok, health: 'hang', tasklist: TASKLIST_TWO }));
  check('an error does not hide another check\'s skip reason', both.reasons.length === 1 && both.errors.length === 1);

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
