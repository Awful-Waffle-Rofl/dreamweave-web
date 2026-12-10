/**
 * perf-preflight time limits and lock-wait logging (tools/lib/perf-preflight.ts): every check has a hard time limit and a timeout is an ERROR naming
 * the check, the overall preflight is capped, a timed-out command dies by process group, the locks are released on every path, and a waiting run logs
 * that it is waiting (start, a line per progress interval, the holder when known, acquisition). Injected fakes: a hanging runner and health probe, a
 * fake clock (vi fake timers; a hand-driven now/sleep pair for the vitest-lock loop). The one real command is a `sh` that forks a `sleep`.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { IDLE_MIN_ENV, IDLE_MIN_SECS, LIVE_LOCK_FILE_ENV, LockWaitTimeout, defaultRun, idleMinSecsFrom, idleOverrideProblem, preflight, runLive, withLiveLock, type HealthProbe, type PreflightOpts, type LockOpts, type Runner } from '../tools/lib/perf-preflight.ts';
import { resetLiveOpts } from '../tools/perf-world-reset.ts';

const tmps: string[] = [];
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'pf-limits-')); tmps.push(d); return d; };
afterAll(() => { for (const d of tmps) rmSync(d, { recursive: true, force: true }); });
afterEach(() => { vi.useRealTimers(); });

const SS_QUIET = 'State  Recv-Q Send-Q  Local Address:Port Peer Address:Port\nLISTEN 0      511         127.0.0.1:7717      0.0.0.0:*   \n';
const TASKLIST_NONE = 'INFO: No tasks are running which match the specified criteria.\r\n';
/** A runner that answers every command like a quiet, idle owner's machine, except `hang`, which never answers. */
function runner(hang: string[] = []): Runner {
  return (cmd, args) => {
    const ps = args[2] ?? '';
    const key = cmd === 'powershell.exe' ? (ps.includes('GetLastInputInfo') ? 'idle' : ps.includes('Get-NetTCPConnection') ? 'ports' : ps.includes('SessionId') ? 'session' : 'cpu') : cmd;
    if (hang.includes(key)) return new Promise<never>(() => undefined);
    const out: Record<string, string> = { idle: '5000.5\r\n', ports: '135\r\n445\r\n', session: '1\r\n1\r\n1\r\n', cpu: '12\r\n', 'tasklist.exe': TASKLIST_NONE, ss: SS_QUIET };
    return Promise.resolve({ code: 0, stdout: out[key] ?? '' });
  };
}
const health: HealthProbe = async () => 1;
const LINUX = process.platform === 'linux';
const REPO = resolve(import.meta.dirname, '..');
/** A hand-driven clock for the lock-wait loop. `sleep` throws once more than 1e9 ms of fake time has passed, so a dropped deadline fails fast instead of hanging. */
function fakeClock(start = 1_000_000, onSleep?: (t: number) => void): { now: () => number; sleep: (ms: number) => Promise<void> } {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms) => { t += ms; if (t - start > 1e9) throw new Error('fake clock ran past 1e9 ms: a deadline was dropped'); onSleep?.(t - start); },
  };
}
/** True when `flock -n` on the file succeeds, i.e. nobody holds it. */
const flockFree = (file: string): boolean => spawnSync('flock', ['-n', file, 'true']).status === 0;
/** Gone for good: no such pid, or a zombie awaiting reaping. */
async function pidGone(pid: number, tries = 60): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    try { process.kill(pid, 0); } catch { return true; }
    try { if (/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8'))) return true; } catch { return true; }
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}
const hangingHealth: HealthProbe = () => new Promise<never>(() => undefined);

describe('preflight check time limits', () => {
  it('logs a start line and one line per check with its duration', async () => {
    const lines: string[] = [];
    const r = await preflight({ run: runner(), health, log: (l) => lines.push(l) });
    expect(r.ok).toBe(true);
    expect(lines[0]).toMatch(/^preflight: start \(7 checks/);
    for (const name of ['bridge health', 'Windows idle time', 'acclient.exe check', 'ss port check', 'Windows port check', 'session check', 'Windows CPU']) {
      expect(lines.some((l) => l.startsWith(`preflight check ${name}: ok (`) && /\(\d+\.\d s\)$/.test(l)), name).toBe(true);
    }
    expect(lines.at(-1)).toMatch(/^preflight: done in \d+\.\d s: 0 reason\(s\), 0 error\(s\)/);
  });

  it('a hanging check is an ERROR naming the check after its limit, never a pass; the others still report', async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const p = preflight({ run: runner(['tasklist.exe']), health, log: (l) => lines.push(l), now: () => Date.now() });
    await vi.advanceTimersByTimeAsync(25_000);
    const r = await p;
    expect(r.ok).toBe(false);
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatch(/^acclient\.exe check: .*tasklist timed out/);
    expect(lines.some((l) => /preflight check acclient\.exe check: TIMED OUT after 20\.\d s \(limit 20 s\)/.test(l))).toBe(true);
    expect(lines.some((l) => l.startsWith('preflight check ss port check: ok'))).toBe(true);
  });

  it('a hanging bridge health probe is an error naming the bridge check', async () => {
    vi.useFakeTimers();
    const p = preflight({ run: runner(), health: hangingHealth, log: () => undefined });
    await vi.advanceTimersByTimeAsync(25_000);
    const r = await p;
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/bridge health: bridge health timed out/);
  });

  it('a per-check override applies to that check only', async () => {
    vi.useFakeTimers();
    const p = preflight({ run: runner(['ss']), health, log: () => undefined, checkTimeoutMs: { 'ss port check': 2_000 } });
    await vi.advanceTimersByTimeAsync(4_000);
    const r = await p;
    expect(r.errors).toHaveLength(1);
    expect(r.errors[0]).toMatch(/^ss port check: .*timed out after 2500 ms/);
  });

  it('the overall cap ends a preflight whose checks are allowed longer, naming what was still running', async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const p = preflight({ run: runner(['ss', 'idle']), health, log: (l) => lines.push(l), timeoutMs: 600_000, overallMs: 5_000 });
    await vi.advanceTimersByTimeAsync(6_000);
    const r = await p;
    expect(r.ok).toBe(false);
    expect(r.errors.join('\n')).toMatch(/ss port check: preflight overall cap of 5 s exceeded/);
    expect(r.errors.join('\n')).toMatch(/Windows idle time: preflight overall cap of 5 s exceeded/);
    expect(lines.some((l) => /OVERALL CAP of 5 s hit; still running: .*ss port check/.test(l))).toBe(true);
  });

  it('a hung Windows CPU reading is logged and never an error (it is a fact for the record)', async () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const p = preflight({ run: runner(['cpu']), health, log: (l) => lines.push(l) });
    await vi.advanceTimersByTimeAsync(25_000);
    const r = await p;
    expect(r.ok).toBe(true);
    expect(r.facts.windowsCpuPct).toBeNull();
    expect(lines.some((l) => /^preflight check Windows CPU: UNAVAILABLE \(.*timed out.*not an error\)$/.test(l))).toBe(true);
    expect(lines.some((l) => /^preflight check Windows CPU: ok/.test(l))).toBe(false);
  });
});

describe.skipIf(!LINUX)('a timed-out command dies by process group', () => {
  it('defaultRun kills the grandchild a shell forked, not just the shell', async () => {
    const dir = tmp();
    const pidFile = join(dir, 'grandchild.pid');
    const t0 = Date.now();
    await expect(defaultRun('sh', ['-c', `sleep 60 & echo $! > ${pidFile}; wait`], 700)).rejects.toThrow(/timed out after 700 ms/);
    expect(Date.now() - t0).toBeLessThan(5_000);
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(pid).toBeGreaterThan(1);
    const dead = async (): Promise<boolean> => {
      for (let i = 0; i < 40; i++) {
        try { const st = readFileSync(`/proc/${pid}/stat`, 'utf8'); if (/\) Z /.test(st)) return true; } catch { return true; }
        await new Promise((r) => setTimeout(r, 50));
      }
      return false;
    };
    const gone = await dead();
    if (!gone) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    expect(gone).toBe(true);
  });
  it('a normal command still returns its exit code and stdout', async () => {
    expect(await defaultRun('sh', ['-c', 'echo hi; exit 3'], 5_000)).toEqual({ code: 3, stdout: 'hi\n' });
    await expect(defaultRun('definitely-not-a-command-xyz', [], 1_000)).rejects.toThrow();
  });
});

describe.skipIf(!LINUX)('the lock is released on every path, including a preflight timeout', () => {
  it('runLive with a hanging check returns 2 naming the check, never runs fn, and both locks are free afterwards', async () => {
    const d = tmp();
    const lo: LockOpts & PreflightOpts = { flockFile: join(d, 'live.lock'), vitestLockDir: join(d, 'vitest.lock'), waitSecs: 2, log: () => undefined, run: runner(['tasklist.exe']), health, timeoutMs: 150 };
    let ran = false;
    const errs: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errs.push(a.join(' ')); });
    let code: number;
    try { code = await runLive(async () => { ran = true; return 0; }, lo); } finally { spy.mockRestore(); }
    expect(code).toBe(2);
    expect(ran).toBe(false);
    expect(errs.join('\n')).toMatch(/preflight could not run:[\s\S]*acclient\.exe check/);
    expect(existsSync(join(d, 'vitest.lock'))).toBe(false);
    let again = false;
    await withLiveLock(async () => { again = true; }, { ...lo, waitSecs: 1 });
    expect(again).toBe(true);
  }, 15_000);
});

describe.skipIf(!LINUX)('a wrapper that holds the real live-stack lock hands the tool a private lock file (DW_LIVE_LOCK_FILE)', () => {
  it('withLiveLock takes the file named by the variable (held while fn runs, free after), logs the override, and leaves the real lock file alone', async () => {
    const d = tmp();
    const priv = join(d, 'private.lock');
    const lines: string[] = [];
    const prev = process.env[LIVE_LOCK_FILE_ENV];
    process.env[LIVE_LOCK_FILE_ENV] = priv;
    try {
      let heldInside = false;
      await withLiveLock(async () => { heldInside = spawnSync('flock', ['-n', priv, 'true']).status !== 0; }, { vitestLockDir: join(d, 'v.lock'), waitSecs: 5, log: (l) => lines.push(l) });
      expect(heldInside).toBe(true);
      expect(spawnSync('flock', ['-n', priv, 'true']).status).toBe(0); // released afterwards
      expect(lines.join('\n')).toContain(`${LIVE_LOCK_FILE_ENV} is set, taking ${priv}`);
      // an explicit flockFile option wins over the variable (the existing tests pass one and must never touch the override)
      const explicit = join(d, 'explicit.lock'); lines.length = 0;
      await withLiveLock(async () => undefined, { flockFile: explicit, vitestLockDir: join(d, 'v2.lock'), waitSecs: 5, log: (l) => lines.push(l) });
      expect(lines.join('\n')).not.toContain('is set, taking');
    } finally { if (prev === undefined) delete process.env[LIVE_LOCK_FILE_ENV]; else process.env[LIVE_LOCK_FILE_ENV] = prev; }
  }, 15_000);
});

describe.skipIf(!LINUX)('lock waits say they are waiting', () => {
  /** A live process whose pid can own the vitest lock dir for the test. */
  const holderProc = (): { pid: number; stop(): void } => {
    const c = spawn('sleep', ['120'], { stdio: 'ignore' });
    return { pid: c.pid!, stop: () => { c.kill('SIGKILL'); } };
  };

  it('the vitest-lock wait logs its start with the holder, a line every 60 s, and the timeout; the live-stack lock is FREE the whole time (F3)', async () => {
    const d = tmp();
    const vdir = join(d, 'vitest.lock');
    const live = join(d, 'live.lock');
    const h = holderProc();
    mkdirSync(vdir);
    writeFileSync(join(vdir, 'owner.json'), JSON.stringify({ pid: h.pid, cwd: '/some/other/worktree', started: '2026-12-05T02:06:54.698Z' }));
    const lines: string[] = [];
    const freeAt: boolean[] = [];
    const clock = fakeClock(1_000_000, () => { freeAt.push(flockFree(live)); });
    try {
      await expect(withLiveLock(async () => 0, { flockFile: live, vitestLockDir: vdir, waitSecs: 150, log: (l) => lines.push(l), ...clock })).rejects.toThrow(LockWaitTimeout);
      expect(freeAt.length).toBeGreaterThan(100);
      expect(freeAt.every(Boolean)).toBe(true);
      expect(lines.filter((l) => /^live-lock: waiting for .*live\.lock/.test(l))).toHaveLength(0);
      expect(lines.filter((l) => /^live-lock: waiting for the vitest lock/.test(l))).toHaveLength(1);
      expect(lines.find((l) => /^live-lock: waiting for the vitest lock/.test(l))).toMatch(/holding no lock\); holder: pid \d+ \(alive\), cwd \/some\/other\/worktree, since 2026-12-05T02:06:54/);
      const still = lines.filter((l) => /still waiting for the vitest lock/.test(l));
      expect(still).toHaveLength(2);
      expect(still[0]).toMatch(/\(60 s of 150 s\)/);
      expect(still[1]).toMatch(/\(120 s of 150 s\)/);
      expect(readFileSync(join(vdir, 'owner.json'), 'utf8')).toContain('/some/other/worktree'); // not ours: left alone
      rmSync(vdir, { recursive: true, force: true });
      let again = false;
      await withLiveLock(async () => { again = true; }, { flockFile: live, vitestLockDir: vdir, waitSecs: 1, log: () => undefined });
      expect(again).toBe(true);
    } finally { h.stop(); }
  });

  it('runLive turns a lock-wait timeout into exit 10 (a skip), never an error, and never runs fn (F3)', async () => {
    const d = tmp();
    const vdir = join(d, 'vitest.lock');
    const h = holderProc();
    mkdirSync(vdir);
    writeFileSync(join(vdir, 'owner.json'), JSON.stringify({ pid: h.pid, cwd: '/x' }));
    const errs: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errs.push(a.join(' ')); });
    let ran = false;
    try {
      const code = await runLive(async () => { ran = true; return 0; }, { flockFile: join(d, 'live.lock'), vitestLockDir: vdir, waitSecs: 5, log: () => undefined, run: runner(), health, ...fakeClock() });
      expect(code).toBe(10);
    } finally { spy.mockRestore(); h.stop(); }
    expect(ran).toBe(false);
    expect(errs.join('\n')).toMatch(/preflight: SKIP[\s\S]*could not take the vitest lock/);
  });

  it('the vitest lock taken while the flock was being waited for: the flock is released, the wait goes round again, and the run then proceeds (F3)', async () => {
    const d = tmp();
    const vdir = join(d, 'vitest.lock');
    const live = join(d, 'live.lock');
    const h = holderProc();
    const lines: string[] = [];
    let created = false;
    const freeWhileWaiting: boolean[] = [];
    // the "acquired live.lock" log line is written between taking the flock and trying the vitest lock: a rival takes the vitest lock right then
    const log = (l: string): void => {
      lines.push(l);
      if (!created && /acquired .*live\.lock/.test(l)) { created = true; mkdirSync(vdir); writeFileSync(join(vdir, 'owner.json'), JSON.stringify({ pid: h.pid, cwd: '/rival' })); }
    };
    const clock = fakeClock(0, (el) => { freeWhileWaiting.push(flockFree(live)); if (el >= 3000) rmSync(vdir, { recursive: true, force: true }); });
    let ran = false;
    try { await withLiveLock(async () => { ran = true; }, { flockFile: live, vitestLockDir: vdir, waitSecs: 60, log, ...clock }); } finally { h.stop(); }
    expect(ran).toBe(true);
    expect(lines.some((l) => /was taken while we waited for the live-stack lock/.test(l))).toBe(true);
    expect(lines.filter((l) => /acquired .*live\.lock/.test(l))).toHaveLength(2);
    expect(freeWhileWaiting.length).toBeGreaterThan(0);
    expect(freeWhileWaiting.every(Boolean)).toBe(true);
  });

  it('a vitest lock freed mid-wait is acquired and logged', async () => {
    const d = tmp();
    const vdir = join(d, 'vitest.lock');
    const h = holderProc();
    mkdirSync(vdir);
    writeFileSync(join(vdir, 'owner.json'), JSON.stringify({ pid: h.pid, cwd: '/x' }));
    const lines: string[] = [];
    try {
      let ran = false;
      await withLiveLock(async () => { ran = true; }, { flockFile: join(d, 'live.lock'), vitestLockDir: vdir, waitSecs: 600, log: (l) => lines.push(l), ...fakeClock(0, (el) => { if (el >= 70_000) rmSync(vdir, { recursive: true, force: true }); }) });
      expect(ran).toBe(true);
      expect(lines.filter((l) => /still waiting for the vitest lock/.test(l))).toHaveLength(1);
      expect(lines.some((l) => /acquired the vitest lock .* after 70\.0 s/.test(l))).toBe(true);
    } finally { h.stop(); }
  });

  it('the flock wait logs its start, names the holder from the sidecar, logs progress, and logs acquisition', async () => {
    const d = tmp();
    const lo: LockOpts = { flockFile: join(d, 'live.lock'), vitestLockDir: join(d, 'vitest.lock'), waitSecs: 1, progressMs: 150 };
    const outer: string[] = [];
    const inner: string[] = [];
    let innerErr = '';
    await withLiveLock(async () => {
      expect(existsSync(`${lo.flockFile}.holder`)).toBe(true);
      try { await withLiveLock(async () => 0, { ...lo, vitestLockDir: join(d, 'v2.lock'), log: (l) => inner.push(l) }); } catch (e) { innerErr = (e as Error).message; }
    }, { ...lo, log: (l) => outer.push(l) });
    expect(outer.some((l) => /live-lock: acquired .*live\.lock after/.test(l))).toBe(true);
    expect(inner[0]).toMatch(new RegExp(`live-lock: waiting for .*live\\.lock \\(up to 1 s; flock pid \\d+\\); holder: pid ${process.pid} \\(alive\\)`));
    expect(inner.some((l) => /still waiting for .*live\.lock \(\d+ s of 1 s\); holder: pid /.test(l))).toBe(true);
    expect(innerErr).toMatch(/could not take .*live\.lock within 1 s/);
    expect(innerErr).toBeTruthy();
    expect(existsSync(`${lo.flockFile}.holder`)).toBe(false);
  }, 15_000);
});


describe.skipIf(!LINUX)('F5: a stale holder sidecar is called stale', () => {
  it('a .holder file naming a dead pid logs "unknown (stale sidecar from pid N, gone)"; a live one names the pid', async () => {
    const d = tmp();
    const live = join(d, 'live.lock');
    const dead = spawnSync('true');
    // a pid that is certainly gone: a child that already exited
    const gonePid = (() => { const c = spawn('true'); const pid = c.pid!; return new Promise<number>((r) => c.once('exit', () => r(pid))); })();
    const pid = await gonePid;
    expect(dead.status).toBe(0);
    writeFileSync(`${live}.holder`, JSON.stringify({ pid, cwd: '/old', started: '2026-12-01T00:00:00Z' }));
    const holder = spawn('flock', [live, 'sleep', '5'], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 300));
    const lines: string[] = [];
    try {
      await expect(withLiveLock(async () => 0, { flockFile: live, vitestLockDir: join(d, 'v.lock'), waitSecs: 1, log: (l) => lines.push(l) })).rejects.toThrow(LockWaitTimeout);
    } finally { holder.kill('SIGKILL'); }
    expect(lines.find((l) => /^live-lock: waiting for .*live\.lock/.test(l))).toMatch(new RegExp(`holder: unknown \\(stale sidecar from pid ${pid}, gone\\)$`));
  }, 15_000);
});

describe.skipIf(!LINUX)('F4: detached children die with the runner on SIGTERM', () => {
  /** Run a throwaway script in its own node process (the repo's tsx loader, absolute imports) and return it with the stdout seen so far. */
  function runScript(body: string): { proc: ReturnType<typeof spawn>; out: () => string; dir: string } {
    const dir = tmp();
    const file = join(dir, 'script.mts');
    const pf = pathToFileURL(join(REPO, 'tools/lib/perf-preflight.ts')).href;
    writeFileSync(file, `import { withLiveLock, defaultRun } from '${pf}';\n${body}\n`);
    const tsx = pathToFileURL(join(REPO, 'node_modules/tsx/dist/esm/index.mjs')).href;
    const proc = spawn(process.execPath, ['--import', tsx, file], { stdio: ['ignore', 'pipe', 'inherit'], cwd: REPO });
    let out = '';
    proc.stdout!.on('data', (c: Buffer) => { out += c.toString(); });
    return { proc, out: () => out, dir };
  }
  async function until(f: () => boolean, ms = 20_000): Promise<void> { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 50)); } }

  it('SIGTERM of a runner that waits for the live-stack lock leaves no `flock -w` child (identified by the pid it logged)', async () => {
    const d = tmp();
    const live = join(d, 'live.lock');
    const holder = spawn('flock', [live, 'sleep', '60'], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 300));
    const s = runScript(`await withLiveLock(async () => 0, { flockFile: ${JSON.stringify(live)}, vitestLockDir: ${JSON.stringify(join(d, 'v.lock'))}, waitSecs: 30, log: (l) => console.log(l) });`);
    let waiterPid = 0;
    try {
      await until(() => /flock pid (\d+)/.test(s.out()));
      waiterPid = Number(/flock pid (\d+)/.exec(s.out())![1]);
      expect(waiterPid).toBeGreaterThan(1);
      process.kill(waiterPid, 0); // alive while its parent waits
      const exited = new Promise<string | null>((r) => s.proc.once('exit', (_c, sig) => r(sig)));
      s.proc.kill('SIGTERM');
      expect(await exited).toBe('SIGTERM'); // the runner still dies of the signal
      expect(await pidGone(waiterPid)).toBe(true);
    } finally { holder.kill('SIGKILL'); try { if (waiterPid) process.kill(-waiterPid, 'SIGKILL'); } catch { /* gone */ } s.proc.kill('SIGKILL'); }
  }, 40_000);

  it('SIGTERM of a runner in the middle of a defaultRun command kills that command\'s group', async () => {
    const d = tmp();
    const pidFile = join(d, 'sleep.pid');
    const s = runScript(`console.log('ready'); await defaultRun('sh', ['-c', 'sleep 60 & echo $! > ${pidFile}; wait'], 120000);`);
    let sleepPid = 0;
    try {
      await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '');
      sleepPid = Number(readFileSync(pidFile, 'utf8').trim());
      process.kill(sleepPid, 0);
      s.proc.kill('SIGTERM');
      expect(await pidGone(sleepPid)).toBe(true);
    } finally { try { if (sleepPid) process.kill(sleepPid, 'SIGKILL'); } catch { /* gone */ } s.proc.kill('SIGKILL'); }
  }, 40_000);
});

describe.skipIf(!LINUX)('B1: the signal tracker does not double-fire other handlers', () => {
  async function until(f: () => boolean, ms = 20_000): Promise<void> { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 50)); } }
  it('with a graceful once-handler and an account-lock-style last-listener hook beside a tracked group, SIGTERM runs the graceful cleanup to the end and the group is dead', async () => {
    const dir = tmp();
    const marker = join(dir, 'graceful.done');
    const pidFile = join(dir, 'sleep.pid');
    const file = join(dir, 'script.mts');
    const pf = pathToFileURL(join(REPO, 'tools/lib/perf-preflight.ts')).href;
    writeFileSync(file, `import { writeFileSync } from 'node:fs';
import { defaultRun } from '${pf}';
// temp-profile style: graceful cleanup that takes 500 ms, then exit
process.once('SIGTERM', () => { setTimeout(() => { writeFileSync(${JSON.stringify(marker)}, 'done'); process.exit(0); }, 500); });
// account-lock style: re-raise only when this is the last listener
const hook = (): void => { if (process.listenerCount('SIGTERM') === 1) { process.removeListener('SIGTERM', hook); process.kill(process.pid, 'SIGTERM'); } };
process.on('SIGTERM', hook);
await defaultRun('sh', ['-c', 'sleep 60 & echo $! > ${pidFile}; wait'], 120000);
`);
    const tsx = pathToFileURL(join(REPO, 'node_modules/tsx/dist/esm/index.mjs')).href;
    const proc = spawn(process.execPath, ['--import', tsx, file], { stdio: 'ignore', cwd: REPO });
    const exited = new Promise<{ code: number | null; sig: string | null }>((r) => proc.once('exit', (code, sig) => r({ code, sig })));
    let sleepPid = 0;
    try {
      await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8').trim() !== '');
      sleepPid = Number(readFileSync(pidFile, 'utf8').trim());
      process.kill(sleepPid, 0);
      proc.kill('SIGTERM');
      const res = await exited;
      expect(readFileSync(marker, 'utf8')).toBe('done'); // the graceful cleanup finished
      expect(res).toEqual({ code: 0, sig: null }); // and it, not a re-raised signal, ended the process
      expect(await pidGone(sleepPid)).toBe(true);
    } finally { try { if (sleepPid) process.kill(sleepPid, 'SIGKILL'); } catch { /* gone */ } proc.kill('SIGKILL'); }
  }, 40_000);
});

describe.skipIf(!LINUX || process.getuid?.() === 0)('B2: an unusable lock file is an error, not a lock-wait timeout', () => {
  it('flock exiting 66 (cannot open the file) throws a plain Error from withLiveLock, and runLive does not turn it into exit 10', async () => {
    const d = tmp();
    const ro = join(d, 'ro');
    mkdirSync(ro);
    chmodSync(ro, 0o500);
    const lo = { flockFile: join(ro, 'live.lock'), vitestLockDir: join(d, 'v.lock'), waitSecs: 5, log: () => undefined };
    try {
      const err = await withLiveLock(async () => 0, lo).then(() => null, (e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(LockWaitTimeout);
      expect(err!.message).toMatch(/flock exited 66/);
      const code = await runLive(async () => 0, { ...lo, run: runner(), health }).then((c) => ({ c }), (e: Error) => ({ e }));
      expect('e' in code).toBe(true); // propagates (perf-ab exits 2), never 10
      // and a real wait timeout is still the LockWaitTimeout that maps to 10
      chmodSync(ro, 0o700);
      const holder = spawn('flock', [join(ro, 'live.lock'), 'sleep', '5'], { stdio: 'ignore' });
      await new Promise((r) => setTimeout(r, 300));
      try { expect(await withLiveLock(async () => 0, { ...lo, waitSecs: 1 }).then(() => null, (e: Error) => e)).toBeInstanceOf(LockWaitTimeout); } finally { holder.kill('SIGKILL'); }
    } finally { chmodSync(ro, 0o700); }
  }, 20_000);
});

/** A runner whose owner last touched the machine `idle` seconds ago (and, optionally, whose `ss -ltn` lists extra listening ports). */
function runnerWith(idle: number, ssPorts: number[] = []): Runner {
  const base = runner();
  const ss = SS_QUIET + ssPorts.map((p) => `LISTEN 0      511         127.0.0.1:${p}      0.0.0.0:*   \n`).join('');
  return (cmd, args, to) => {
    if (cmd === 'powershell.exe' && (args[2] ?? '').includes('GetLastInputInfo')) return Promise.resolve({ code: 0, stdout: `${idle}\r\n` });
    if (cmd === 'ss') return Promise.resolve({ code: 0, stdout: ss });
    return base(cmd, args, to);
  };
}
async function withEnv<T>(name: string, value: string | undefined, fn: () => Promise<T>): Promise<T> {
  const had = Object.prototype.hasOwnProperty.call(process.env, name); const prev = process.env[name];
  if (value === undefined) delete process.env[name]; else process.env[name] = value;
  try { return await fn(); } finally { if (had) process.env[name] = prev; else delete process.env[name]; }
}

describe(`${IDLE_MIN_ENV}: an adjustable idle minimum (an owner-present daytime A/B)`, () => {
  it('unset: the default 1200 s; set: the number; anything that is not a non-negative finite number throws with the variable named', () => {
    expect(idleMinSecsFrom({})).toBe(IDLE_MIN_SECS);
    expect(IDLE_MIN_SECS).toBe(1200);
    expect(idleMinSecsFrom({ [IDLE_MIN_ENV]: '0' })).toBe(0);
    expect(idleMinSecsFrom({ [IDLE_MIN_ENV]: '90.5' })).toBe(90.5);
    expect(idleMinSecsFrom({ [IDLE_MIN_ENV]: ' 30 ' })).toBe(30);
    for (const bad of ['', '  ', 'abc', '-1', 'NaN', 'Infinity', '-Infinity', '12s']) {
      expect(() => idleMinSecsFrom({ [IDLE_MIN_ENV]: bad }), JSON.stringify(bad)).toThrow(new RegExp(`${IDLE_MIN_ENV}=.*non-negative number of seconds`));
    }
  });

  it('idleOverrideProblem is the CLI-start check: null for unset and valid values, the throw message for a bad one', () => {
    expect(idleOverrideProblem({})).toBeNull();
    expect(idleOverrideProblem({ [IDLE_MIN_ENV]: '0' })).toBeNull();
    expect(idleOverrideProblem({ [IDLE_MIN_ENV]: 'soon' })).toMatch(/PERF_IDLE_MIN_SECS="soon" is not a valid idle minimum/);
    expect(idleOverrideProblem({ [IDLE_MIN_ENV]: '' })).not.toBeNull();
  });

  it('the preflight reads it: owner idle 100 s skips by default, passes at 0 and at 50, skips at 200 naming the 200 s bar, and logs the override', async () => {
    const idle100 = runnerWith(100);
    const dflt = await withEnv(IDLE_MIN_ENV, undefined, () => preflight({ run: idle100, health, log: () => undefined }));
    expect(dflt.ok).toBe(false);
    expect(dflt.reasons.join('\n')).toContain('need 1200 s idle');
    for (const v of ['0', '50']) {
      const lines: string[] = [];
      const r = await withEnv(IDLE_MIN_ENV, v, () => preflight({ run: idle100, health, log: (l) => lines.push(l) }));
      expect(r.reasons, v).toEqual([]);
      expect(r.ok, v).toBe(true);
      expect(lines.some((l) => l.includes(`idle minimum ${v} s from ${IDLE_MIN_ENV}`)), v).toBe(true);
    }
    const strict = await withEnv(IDLE_MIN_ENV, '200', () => preflight({ run: idle100, health, log: () => undefined }));
    expect(strict.reasons.join('\n')).toContain('need 200 s idle');
  });

  it('an explicit idleMinSecs option wins over the variable (perf-ablate --attended passes 0), and a bad variable fails the preflight loudly, not as a pass', async () => {
    const r = await withEnv(IDLE_MIN_ENV, '5000', () => preflight({ run: runnerWith(100), health, idleMinSecs: 0, log: () => undefined }));
    expect(r.ok).toBe(true);
    await expect(withEnv(IDLE_MIN_ENV, 'soon', () => preflight({ run: runnerWith(100), health, log: () => undefined }))).rejects.toThrow(/PERF_IDLE_MIN_SECS="soon"/);
  });
});

describe('perf-world-reset: the preflight does not skip on the attached Edge it runs against (the 2026-12-04 morning crowd cleanup, exit 10 on port 9345)', () => {
  const EDGE = ['--attach', 'http://127.0.0.1:9345'];
  it('with --attach (or AC_ATTACH) naming the Edge that is listening on 9345 the preflight passes; the same listener without an attach setting still skips', async () => {
    const run = runnerWith(5000, [9345]);
    const go = (args: string[], env: NodeJS.ProcessEnv) => preflight({ run, health, log: () => undefined, ...resetLiveOpts(args, env) });
    const viaFlag = await go(EDGE, {});
    expect(viaFlag.reasons).toEqual([]);
    const viaEnv = await go([], { AC_ATTACH: 'http://127.0.0.1:9345' });
    expect(viaEnv.reasons).toEqual([]);
    // Controls: the failure is reachable (the old behaviour: the default port list), and a stranger's Edge on 9345 with no attach still blocks.
    const old = await preflight({ run, health, log: () => undefined });
    expect(old.reasons).toEqual(['port(s) already listening: 9345']);
    const stranger = await go([], {});
    expect(stranger.reasons).toEqual(['port(s) already listening: 9345']);
    // Only the attached port is exempt: Vite's 3215 listening still skips an attached run.
    const vite = await preflight({ run: runnerWith(5000, [9345, 3215]), health, log: () => undefined, ...resetLiveOpts(EDGE, {}) });
    expect(vite.reasons).toEqual(['port(s) already listening: 3215']);
  });
});
