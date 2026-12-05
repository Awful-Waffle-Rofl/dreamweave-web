/**
 * perf-preflight time limits and lock-wait logging (tools/lib/perf-preflight.ts): every check has a hard time limit and a timeout is an ERROR naming
 * the check, the overall preflight is capped, a timed-out command dies by process group, the locks are released on every path, and a waiting run logs
 * that it is waiting (start, a line per progress interval, the holder when known, acquisition). Injected fakes: a hanging runner and health probe, a
 * fake clock (vi fake timers; a hand-driven now/sleep pair for the vitest-lock loop). The one real command is a `sh` that forks a `sleep`.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { defaultRun, preflight, runLive, withLiveLock, type HealthProbe, type PreflightOpts, type LockOpts, type Runner } from '../tools/lib/perf-preflight.ts';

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
    const p = preflight({ run: runner(['cpu']), health, log: () => undefined });
    await vi.advanceTimersByTimeAsync(25_000);
    const r = await p;
    expect(r.ok).toBe(true);
    expect(r.facts.windowsCpuPct).toBeNull();
  });
});

describe('a timed-out command dies by process group', () => {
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

describe('the lock is released on every path, including a preflight timeout', () => {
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

describe('lock waits say they are waiting', () => {
  /** A live process whose pid can own the vitest lock dir for the test. */
  const holderProc = (): { pid: number; stop(): void } => {
    const c = spawn('sleep', ['120'], { stdio: 'ignore' });
    return { pid: c.pid!, stop: () => { c.kill('SIGKILL'); } };
  };

  it('the vitest-lock wait logs its start with the holder, a line every 60 s, and the timeout; the live-stack lock is released', async () => {
    const d = tmp();
    const vdir = join(d, 'vitest.lock');
    const h = holderProc();
    mkdirSync(vdir);
    writeFileSync(join(vdir, 'owner.json'), JSON.stringify({ pid: h.pid, cwd: '/some/other/worktree', started: '2026-12-05T02:06:54.698Z' }));
    let t = 1_000_000;
    const lines: string[] = [];
    try {
      await expect(withLiveLock(async () => 0, { flockFile: join(d, 'live.lock'), vitestLockDir: vdir, waitSecs: 150, log: (l) => lines.push(l), now: () => t, sleep: async (ms) => { t += ms; } })).rejects.toThrow(/could not take the vitest lock .* within 150 s \(holder: pid \d+ \(alive\), cwd \/some\/other\/worktree/);
      expect(lines.filter((l) => /^live-lock: waiting for the vitest lock/.test(l))).toHaveLength(1);
      expect(lines.find((l) => /^live-lock: waiting for the vitest lock/.test(l))).toMatch(/while HOLDING the live-stack lock\); holder: pid \d+ \(alive\), cwd \/some\/other\/worktree, since 2026-12-05T02:06:54/);
      const still = lines.filter((l) => /still waiting for the vitest lock/.test(l));
      expect(still).toHaveLength(2);
      expect(still[0]).toMatch(/\(60 s of 150 s\)/);
      expect(still[1]).toMatch(/\(120 s of 150 s\)/);
      expect(readFileSync(join(vdir, 'owner.json'), 'utf8')).toContain('/some/other/worktree'); // not ours: left alone
      let again = false;
      await rm1(d, vdir);
      await withLiveLock(async () => { again = true; }, { flockFile: join(d, 'live.lock'), vitestLockDir: vdir, waitSecs: 1, log: () => undefined });
      expect(again).toBe(true);
    } finally { h.stop(); }
  });

  it('a vitest lock freed mid-wait is acquired and logged', async () => {
    const d = tmp();
    const vdir = join(d, 'vitest.lock');
    const h = holderProc();
    mkdirSync(vdir);
    writeFileSync(join(vdir, 'owner.json'), JSON.stringify({ pid: h.pid, cwd: '/x' }));
    let t = 0;
    const lines: string[] = [];
    try {
      let ran = false;
      await withLiveLock(async () => { ran = true; }, { flockFile: join(d, 'live.lock'), vitestLockDir: vdir, waitSecs: 600, log: (l) => lines.push(l), now: () => t, sleep: async (ms) => { t += ms; if (t >= 70_000) rmSync(vdir, { recursive: true, force: true }); } });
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
    expect(inner[0]).toMatch(new RegExp(`live-lock: waiting for .*live\\.lock \\(up to 1 s\\); holder: pid ${process.pid} \\(alive\\)`));
    expect(inner.some((l) => /still waiting for .*live\.lock \(\d+ s of 1 s\); holder: pid /.test(l))).toBe(true);
    expect(innerErr).toMatch(/could not take .*live\.lock within 1 s/);
    expect(existsSync(`${lo.flockFile}.holder`)).toBe(false);
  }, 15_000);
});

async function rm1(_d: string, vdir: string): Promise<void> { rmSync(vdir, { recursive: true, force: true }); }
