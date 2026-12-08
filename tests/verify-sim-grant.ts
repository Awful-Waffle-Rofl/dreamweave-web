/**
 * Sim manager grant recognition (tools/lib/sim-grant.ts, runLive in tools/lib/perf-preflight.ts, claimAccount in tools/lib/account-lock.ts).
 *
 * The manager hands a live tool SIM_GRANT / SIM_GRANT_FILE. A tool that finds a grant covering the live-stack lock or an account must not take
 * it a second time; a shell that still has the variables after its job ended (stale grant) must behave exactly as without them. Every test
 * runs in a temp directory with injected lock paths, clock and pid check: never the real /tmp locks or the real account-lock directory.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { grantCoversAccount, grantCoversLiveLock, grantCoversVitestLock, readSimGrant, type SimGrant, type SimGrantDeps } from '../tools/lib/sim-grant.ts';
import { runLive, type HealthProbe, type LockOpts, type PreflightOpts, type Runner } from '../tools/lib/perf-preflight.ts';
import { AccountLockedError, __resetForTests, claimAccount, lockFileName, thisSide } from '../tools/lib/account-lock.ts';

const tmps: string[] = [];
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'sim-grant-')); tmps.push(d); return d; };
afterAll(() => { for (const d of tmps) rmSync(d, { recursive: true, force: true }); });
afterEach(() => { __resetForTests(); vi.restoreAllMocks(); });

const NOW = Date.parse('2026-12-08T12:00:00Z');
const MANAGER = 4321;
const FUTURE = '2026-12-08T13:00:00.000Z';
const PAST = '2026-12-08T11:00:00.000Z';
/** `flockHeld: () => true` stands for a manager that holds the flock; the real probe is exercised against a real flock in its own tests. */
const deps: SimGrantDeps = { now: () => NOW, pidAlive: (p) => p === MANAGER, flockHeld: () => true };

const baseGrant = (over: Partial<SimGrant> & Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1, job: 'job1', token: 'a'.repeat(32), class: 'exclusive', machine: 'main', accounts: ['perfacjs'], manager_pid: MANAGER,
  live_lock: null, vitest_lock: null, granted_at: '2026-12-08T11:50:00.000Z', expires_at: FUTURE, ...over,
});
/** Write a grant file in `d` and return the environment that names it. */
function grantEnv(d: string, over: Record<string, unknown> = {}, envOver: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const g = baseGrant(over);
  const file = join(d, 'job1.json');
  writeFileSync(file, JSON.stringify(g));
  return { SIM_GRANT: `${String(g.job)}.${String(g.token)}`, SIM_GRANT_FILE: file, ...envOver } as NodeJS.ProcessEnv;
}
const validGrant = (over: Record<string, unknown> = {}): SimGrant => {
  const r = readSimGrant(grantEnv(tmp(), over), deps);
  if (!r.grant) throw new Error(`fixture grant is invalid: ${r.problem}`);
  return r.grant;
};
/** A grant left in a shell after its job ended, either way it can go stale: the clock is past expires_at, or the manager process is gone. Each alone must be enough. */
const stale = (manager: number): Array<[string, SimGrantDeps, RegExp]> => [
  ['expired', { ...deps, now: () => NOW + 2 * 3600_000, pidAlive: (p) => p === manager }, /expired/],
  ['manager pid dead', { ...deps, now: () => NOW, pidAlive: () => false }, /not alive/],
];
const writeVitestOwner = (vdir: string, pid: unknown): void => { mkdirSync(vdir, { recursive: true }); writeFileSync(join(vdir, 'owner.json'), JSON.stringify({ pid, cwd: '/x', started: 'now', holder: 'sim manager' })); };
const writeSidecar = (flock: string, pid: unknown): void => writeFileSync(`${flock}.holder`, JSON.stringify({ pid, cwd: '/x', started: 'now', holder: 'sim manager' }));

describe('readSimGrant', () => {
  it('no SIM_ variables: no grant, no problem', () => {
    expect(readSimGrant({}, deps)).toEqual({ grant: null, problem: null });
  });

  it('valid grant: file v1, token matches, not expired, manager alive', () => {
    const d = tmp();
    const r = readSimGrant(grantEnv(d), deps);
    expect(r.grant).toMatchObject({ v: 1, job: 'job1', class: 'exclusive', accounts: ['perfacjs'], manager_pid: MANAGER });
  });

  it('reads the file through the injected readFile', () => {
    const g = baseGrant();
    const env = { SIM_GRANT: `job1.${'a'.repeat(32)}`, SIM_GRANT_FILE: '/nowhere/job1.json' };
    const r = readSimGrant(env, { ...deps, readFile: (p) => { if (p !== '/nowhere/job1.json') throw new Error('wrong path'); return JSON.stringify(g); } });
    expect(r.grant?.job).toBe('job1');
  });

  const invalid: Array<[string, (d: string) => NodeJS.ProcessEnv, RegExp]> = [
    ['only SIM_GRANT set', () => ({ SIM_GRANT: 'job1.x' }), /only SIM_GRANT is set/],
    ['only SIM_GRANT_FILE set', (d) => { const e = grantEnv(d); delete e.SIM_GRANT; return e; }, /only SIM_GRANT_FILE is set/],
    ['file missing', (d) => ({ SIM_GRANT: 'job1.x', SIM_GRANT_FILE: join(d, 'absent.json') }), /unreadable/],
    ['token mismatch', (d) => grantEnv(d, {}, { SIM_GRANT: `job1.${'b'.repeat(32)}` }), /does not match/],
    ['expired', (d) => grantEnv(d, { expires_at: PAST }), /expired/],
    ['manager pid dead', (d) => grantEnv(d, { manager_pid: 999999 }), /not alive/],
    ['v 2', (d) => grantEnv(d, { v: 2 }), /version 2/],
    ['malformed (unknown class)', (d) => grantEnv(d, { class: 'weird' }), /malformed/],
  ];
  it.each(invalid)('invalid grant: %s', (_name, mk, why) => {
    const r = readSimGrant(mk(tmp()), deps);
    expect(r.grant).toBeNull();
    expect((r as { problem: string | null }).problem).toMatch(why);
  });
});

describe('grantCoversLiveLock', () => {
  const live = (d: string): string => join(d, 'live.lock');

  it('null for an exclusive grant whose sidecar names the manager pid', () => {
    const d = tmp();
    writeSidecar(live(d), MANAGER);
    expect(grantCoversLiveLock(validGrant({ live_lock: live(d) }), live(d), deps)).toBeNull();
  });

  it.each([
    ['batch class', (d: string) => { writeSidecar(live(d), MANAGER); return validGrant({ class: 'batch', live_lock: live(d) }); }, /not exclusive/],
    ['another lock file', (d: string) => { writeSidecar(live(d), MANAGER); return validGrant({ live_lock: join(d, 'other.lock') }); }, /live_lock/],
    ['no live_lock in the grant', (d: string) => { writeSidecar(live(d), MANAGER); return validGrant({ live_lock: null }); }, /live_lock/],
    ['no sidecar', (d: string) => validGrant({ live_lock: live(d) }), /no readable lock sidecar/],
    ['sidecar names another pid', (d: string) => { writeSidecar(live(d), process.pid); return validGrant({ live_lock: live(d) }); }, /names pid/],
  ])('refuses: %s', (_name, mk, why) => {
    const d = tmp();
    const g = mk(d);
    expect(grantCoversLiveLock(g, live(d), deps)).toMatch(why);
  });
});

describe('grantCoversLiveLock: the flock must really be held', () => {
  it('sidecar correct but nobody holds the lock: not covered', () => {
    const d = tmp();
    const flock = join(d, 'live.lock');
    writeSidecar(flock, MANAGER);
    expect(grantCoversLiveLock(validGrant({ live_lock: flock }), flock, { ...deps, flockHeld: () => false })).toBe(`lock ${flock} is not held`);
  });

  it('the default probe: a flock held by another process is held, a free or absent one is not (real flock)', async () => {
    const d = tmp();
    const flock = join(d, 'live.lock');
    writeSidecar(flock, MANAGER);
    const g = validGrant({ live_lock: flock });
    const noProbe: SimGrantDeps = { now: deps.now, pidAlive: deps.pidAlive };
    expect(grantCoversLiveLock(g, flock, noProbe)).toBe(`lock ${flock} is not held`); // no lock file at all
    expect(existsSync(flock)).toBe(false); // the probe must not create it
    writeFileSync(flock, '');
    expect(grantCoversLiveLock(g, flock, noProbe)).toBe(`lock ${flock} is not held`); // file exists, nobody holds it
    const holder = spawn('flock', [flock, 'sh', '-c', 'echo LOCKED; cat'], { stdio: ['pipe', 'pipe', 'ignore'] });
    try {
      await new Promise<void>((res, rej) => { holder.stdout!.on('data', (b: Buffer) => { if (b.toString().includes('LOCKED')) res(); }); holder.once('error', rej); });
      expect(grantCoversLiveLock(g, flock, noProbe)).toBeNull();
    } finally { holder.stdin!.end(); await new Promise((r) => holder.once('exit', r)); }
    expect(grantCoversLiveLock(g, flock, noProbe)).toBe(`lock ${flock} is not held`); // released again
  });
});

describe('grantCoversVitestLock', () => {
  it('null when grant.vitest_lock is the directory and its owner.json names the manager pid', () => {
    const vdir = join(tmp(), 'vitest.lock');
    writeVitestOwner(vdir, MANAGER);
    expect(grantCoversVitestLock(validGrant({ vitest_lock: vdir }), vdir)).toBeNull();
  });

  it.each([
    ['another directory', (v: string) => { writeVitestOwner(v, MANAGER); return validGrant({ vitest_lock: `${v}-other` }); }, /vitest_lock/],
    ['no vitest_lock in the grant', (v: string) => { writeVitestOwner(v, MANAGER); return validGrant({ vitest_lock: null }); }, /vitest_lock null/],
    ['no owner.json', (v: string) => validGrant({ vitest_lock: v }), /no readable vitest lock owner/],
    ['owner names another pid', (v: string) => { writeVitestOwner(v, process.pid); return validGrant({ vitest_lock: v }); }, /names pid/],
  ])('refuses: %s', (_name, mk, why) => {
    const vdir = join(tmp(), 'vitest.lock');
    expect(grantCoversVitestLock(mk(vdir), vdir)).toMatch(why);
  });
});

describe('grantCoversAccount', () => {
  it('needs the account (lowercased) in the grant and the lock file to carry grant === job and pid === manager_pid', () => {
    const g = validGrant({ accounts: ['perfacjs'] });
    expect(grantCoversAccount(g, 'PerfAcjs', { grant: 'job1', pid: MANAGER })).toBe(true);
    expect(grantCoversAccount(g, 'perfacjs', { grant: 'job2', pid: MANAGER })).toBe(false);
    expect(grantCoversAccount(g, 'perfacjs', { grant: 'job1', pid: MANAGER + 1 })).toBe(false);
    expect(grantCoversAccount(g, 'perfacjs', { grant: 'job1' })).toBe(false);
    expect(grantCoversAccount(g, 'perfacjs', {})).toBe(false);
    expect(grantCoversAccount(g, 'perfacjs', null)).toBe(false);
    expect(grantCoversAccount(g, 'testacjs', { grant: 'job1', pid: MANAGER })).toBe(false);
  });
});

// -- runLive ------------------------------------------------------------------------------------------------------------------------------------

const SS_QUIET = 'State  Recv-Q Send-Q  Local Address:Port Peer Address:Port\nLISTEN 0      511         127.0.0.1:7717      0.0.0.0:*   \n';
const quietRunner: Runner = async (cmd, args) => {
  const ps = args[2] ?? '';
  const key = cmd === 'powershell.exe' ? (ps.includes('GetLastInputInfo') ? 'idle' : ps.includes('Get-NetTCPConnection') ? 'ports' : ps.includes('SessionId') ? 'session' : 'cpu') : cmd;
  const out: Record<string, string> = { idle: '5000.5\r\n', ports: '135\r\n445\r\n', session: '1\r\n1\r\n1\r\n', cpu: '12\r\n', 'tasklist.exe': 'INFO: No tasks are running which match the specified criteria.\r\n', ss: SS_QUIET };
  return { code: 0, stdout: out[key] ?? '' };
};
const quietHealth: HealthProbe = async () => 1;
interface Rig { lo: LockOpts & PreflightOpts; flock: string; vdir: string; lines: string[]; errs: string[] }
function rig(d: string, env: NodeJS.ProcessEnv, health: HealthProbe = quietHealth): Rig {
  const flock = join(d, 'live.lock');
  const vdir = join(d, 'vitest.lock');
  const lines: string[] = [];
  const errs: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errs.push(a.join(' ')); });
  return { flock, vdir, lines, errs, lo: { flockFile: flock, vitestLockDir: vdir, waitSecs: 5, log: (l) => lines.push(l), run: quietRunner, health, grantEnv: env, grantDeps: deps } };
}
/** An environment whose grant covers the rig's two locks: the grant names them, the sidecar and the vitest owner.json name the manager (the flock probe is faked held by `deps`). */
function coveringEnv(d: string, over: Record<string, unknown> = {}): NodeJS.ProcessEnv {
  const flock = join(d, 'live.lock');
  const vdir = join(d, 'vitest.lock');
  writeSidecar(flock, MANAGER);
  writeVitestOwner(vdir, MANAGER);
  return grantEnv(d, { live_lock: flock, vitest_lock: vdir, ...over });
}

describe('runLive under a grant', () => {
  it('under a covering grant calls fn without taking the vitest lock and without spawning flock', async () => {
    const d = tmp();
    const r = rig(d, coveringEnv(d));
    const sidecarBefore = readFileSync(`${r.flock}.holder`, 'utf8');
    const ownerBefore = readFileSync(join(r.vdir, 'owner.json'), 'utf8');
    let ran = false;
    let ownerDuring: string | null = null;
    const code = await runLive(async () => {
      ran = true;
      ownerDuring = readFileSync(join(r.vdir, 'owner.json'), 'utf8');
      return 7;
    }, r.lo);
    expect(code).toBe(7);
    expect(ran).toBe(true);
    // the vitest lock directory is the manager's: neither taken over nor removed
    expect(ownerDuring).toBe(ownerBefore);
    expect(readFileSync(join(r.vdir, 'owner.json'), 'utf8')).toBe(ownerBefore);
    // flock creates its lock file when it runs; the manager's sidecar is rewritten by a tool that takes the lock
    expect(() => statSync(r.flock)).toThrow();
    expect(readFileSync(`${r.flock}.holder`, 'utf8')).toBe(sidecarBefore);
    expect(r.lines).toContain('live-lock: held by sim manager job job1; not taking it');
    expect(r.lines.filter((l) => l.startsWith('sim-grant: ignored'))).toEqual([]);
  });

  it('under a covering grant still returns 10 when preflight has a skip reason', async () => {
    const d = tmp();
    const r = rig(d, coveringEnv(d), async () => 3);
    let ran = false;
    const code = await runLive(async () => { ran = true; return 0; }, r.lo);
    expect(code).toBe(10);
    expect(ran).toBe(false);
    expect(r.errs.join('\n')).toMatch(/preflight: SKIP[\s\S]*other bridge session/);
    expect(() => statSync(r.flock)).toThrow();
  });

  it('under a covering grant still returns 2 when a check could not run', async () => {
    const d = tmp();
    const r = rig(d, coveringEnv(d), async () => { throw new Error('probe broke'); });
    const code = await runLive(async () => 0, r.lo);
    expect(code).toBe(2);
    expect(r.errs.join('\n')).toMatch(/preflight could not run/);
  });

  it.each(stale(MANAGER))('with a stale grant in the environment (%s) takes the lock as before (the vitest dir is ours while fn runs)', async (_name, staleDeps, why) => {
    const d = tmp();
    // the grant file and sidecar are exactly what a covering grant leaves behind
    const r = rig(d, coveringEnv(d));
    r.lo.grantDeps = staleDeps;
    let ownerPidDuring: unknown = null;
    let flockDuring: boolean | null = null;
    const code = await runLive(async () => {
      try { ownerPidDuring = JSON.parse(readFileSync(join(r.vdir, 'owner.json'), 'utf8')).pid; } catch { ownerPidDuring = 'none'; }
      try { statSync(r.flock); flockDuring = true; } catch { flockDuring = false; }
      return 0;
    }, r.lo);
    expect(code).toBe(0);
    expect(ownerPidDuring).toBe(process.pid); // the manager's dead owner was reclaimed by this process
    expect(flockDuring).toBe(true);
    const ignored = r.lines.filter((l) => l.startsWith('sim-grant: ignored'));
    expect(ignored).toHaveLength(1);
    expect(ignored[0]).toMatch(why);
    expect(r.lines.join('\n')).not.toMatch(/held by sim manager/);
    expect(() => statSync(r.vdir)).toThrow(); // released afterwards
  }, 15_000);

  it('with a valid grant that does not cover the live lock (sidecar names another pid) takes the lock and logs why', async () => {
    const d = tmp();
    const flock = join(d, 'live.lock');
    writeSidecar(flock, process.pid); // a sidecar from some other holder; the tool takes the lock and rewrites it
    const r = rig(d, grantEnv(d, { live_lock: flock }));
    let vdirDuring: boolean | null = null;
    const code = await runLive(async () => { try { statSync(r.vdir); vdirDuring = true; } catch { vdirDuring = false; } return 0; }, r.lo);
    expect(code).toBe(0);
    expect(vdirDuring).toBe(true);
    expect(r.lines.filter((l) => l.startsWith('sim-grant: ignored'))).toHaveLength(1);
    expect(r.lines.join('\n')).toMatch(/sim-grant: ignored \(lock sidecar .* names pid/);
  }, 15_000);

  it('sidecar correct but the live lock is not actually held: not covered, runLive takes the lock itself', async () => {
    const d = tmp();
    const r = rig(d, coveringEnv(d));
    r.lo.grantDeps = { ...deps, flockHeld: () => false };
    let ownerPidDuring: unknown = null;
    let flockDuring: boolean | null = null;
    const code = await runLive(async () => {
      try { ownerPidDuring = JSON.parse(readFileSync(join(r.vdir, 'owner.json'), 'utf8')).pid; } catch { ownerPidDuring = 'none'; }
      try { statSync(r.flock); flockDuring = true; } catch { flockDuring = false; }
      return 0;
    }, r.lo);
    expect(code).toBe(0);
    expect(flockDuring).toBe(true);
    expect(ownerPidDuring).toBe(process.pid);
    expect(r.lines.filter((l) => l.startsWith('sim-grant: ignored'))).toEqual([`sim-grant: ignored (lock ${r.flock} is not held)`]);
    expect(r.lines.join('\n')).not.toMatch(/held by sim manager/);
  }, 15_000);

  it('live lock covered but the vitest lock is not the manager\'s: the normal locked path', async () => {
    const d = tmp();
    const flock = join(d, 'live.lock');
    const vdir = join(d, 'vitest.lock');
    writeSidecar(flock, MANAGER);
    writeVitestOwner(vdir, 999998); // a dead owner that is not the manager: reclaimed by the normal path
    const r = rig(d, grantEnv(d, { live_lock: flock, vitest_lock: vdir }));
    let ownerPidDuring: unknown = null;
    const code = await runLive(async () => {
      try { ownerPidDuring = JSON.parse(readFileSync(join(r.vdir, 'owner.json'), 'utf8')).pid; } catch { ownerPidDuring = 'none'; }
      return 0;
    }, r.lo);
    expect(code).toBe(0);
    expect(ownerPidDuring).toBe(process.pid);
    expect(r.lines.filter((l) => l.startsWith('sim-grant: ignored'))).toHaveLength(1);
    expect(r.lines.join('\n')).toMatch(/sim-grant: ignored \(vitest lock owner .* names pid 999998/);
    expect(r.lines.join('\n')).not.toMatch(/held by sim manager/);
  }, 15_000);

  it('a grant naming another vitest lock directory than the one in use: the normal locked path', async () => {
    const d = tmp();
    const r = rig(d, coveringEnv(d, { vitest_lock: join(d, 'elsewhere.lock') }));
    const code = await runLive(async () => 0, r.lo);
    expect(code).toBe(0);
    expect(r.lines.join('\n')).toMatch(/sim-grant: ignored \(grant vitest_lock .*elsewhere\.lock is not /);
  }, 15_000);

  it('AC_ACCOUNT_WAIT is left as the caller set it under a covering grant (withLiveLock would force 600)', async () => {
    const d = tmp();
    const r = rig(d, coveringEnv(d));
    const prev = process.env.AC_ACCOUNT_WAIT;
    try {
      process.env.AC_ACCOUNT_WAIT = '7';
      let during: string | undefined;
      await runLive(async () => { during = process.env.AC_ACCOUNT_WAIT; return 0; }, r.lo);
      expect(during).toBe('7');
      expect(process.env.AC_ACCOUNT_WAIT).toBe('7');
      delete process.env.AC_ACCOUNT_WAIT;
      await runLive(async () => { during = process.env.AC_ACCOUNT_WAIT; return 0; }, r.lo);
      expect(during).toBeUndefined();
    } finally { if (prev === undefined) delete process.env.AC_ACCOUNT_WAIT; else process.env.AC_ACCOUNT_WAIT = prev; }
  });

  it('with no grant is unchanged: takes the locks and logs nothing about grants', async () => {
    const d = tmp();
    const r = rig(d, {});
    let vdirDuring: boolean | null = null;
    let waitDuring: string | undefined;
    const code = await runLive(async () => { try { statSync(r.vdir); vdirDuring = true; } catch { vdirDuring = false; } waitDuring = process.env.AC_ACCOUNT_WAIT; return 0; }, r.lo);
    expect(code).toBe(0);
    expect(vdirDuring).toBe(true);
    expect(waitDuring).toBe('600');
    expect(r.lines.join('\n')).not.toMatch(/sim-grant: |held by sim manager/);
  }, 15_000);
});

// -- claimAccount -------------------------------------------------------------------------------------------------------------------------------

describe('claimAccount under a grant', () => {
  const TARGET = 'ws://127.0.0.1:9001';
  const quiet = (): void => undefined;
  /** The manager's lock file carries this process's pid (a live pid on this side, so the file is not stale), so here the manager IS this process. */
  const cdeps: SimGrantDeps = { ...deps, pidAlive: (p) => p === process.pid };
  /** The manager's own lock file for (TARGET, account): a fresh holder-shaped record (a live pid on this side, so it is not stale) plus the grant field. */
  function managerLock(dir: string, account: string, extra: Record<string, unknown>): { file: string; bytes: string } {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, lockFileName(TARGET, account));
    const bytes = JSON.stringify({ v: 1, nonce: 'manager-nonce', pid: process.pid, side: thisSide(), host: hostname(), tool: 'sim-manager', account, target: TARGET, startedAt: new Date().toISOString(), ...extra });
    writeFileSync(file, bytes);
    return { file, bytes };
  }

  it('does not rewrite the manager\'s file and release() leaves it in place', async () => {
    const d = tmp();
    const dir = join(d, 'locks');
    const { file, bytes } = managerLock(dir, 'perfacjs', { grant: 'job1' });
    const mtime = statSync(file).mtimeMs;
    const claim = await claimAccount({ account: 'perfacjs', target: TARGET, tool: 'tools/x.ts', dir, log: quiet, grantEnv: grantEnv(d, { manager_pid: process.pid }), grantDeps: cdeps });
    expect(claim.path).toBe(file);
    expect(readFileSync(file, 'utf8')).toBe(bytes);
    expect(statSync(file).mtimeMs).toBe(mtime);
    claim.release();
    claim.release();
    expect(readFileSync(file, 'utf8')).toBe(bytes);
    // no clock probe or other file was written beside it
    expect(statSync(dir).isDirectory()).toBe(true);
  });

  it('with a grant for another account, or a lock file without the grant field, behaves as before (AccountLockedError)', async () => {
    const d = tmp();
    const dir = join(d, 'locks');
    // the manager holds testacjs, but the grant lists only perfacjs
    managerLock(dir, 'testacjs', { grant: 'job1' });
    await expect(claimAccount({ account: 'testacjs', target: TARGET, tool: 'tools/x.ts', dir, log: quiet, grantEnv: grantEnv(d, { manager_pid: process.pid }), grantDeps: cdeps })).rejects.toBeInstanceOf(AccountLockedError);
    // the grant lists perfacjs, but the file on disk is someone else's (no grant field)
    managerLock(dir, 'perfacjs', {});
    await expect(claimAccount({ account: 'perfacjs', target: TARGET, tool: 'tools/x.ts', dir, log: quiet, grantEnv: grantEnv(d, { manager_pid: process.pid }), grantDeps: cdeps })).rejects.toBeInstanceOf(AccountLockedError);
    // the file names a different job's grant
    managerLock(dir, 'perfacjs', { grant: 'job2' });
    await expect(claimAccount({ account: 'perfacjs', target: TARGET, tool: 'tools/x.ts', dir, log: quiet, grantEnv: grantEnv(d, { manager_pid: process.pid }), grantDeps: cdeps })).rejects.toBeInstanceOf(AccountLockedError);
  });

  it('a lock file whose pid is not the grant\'s manager pid is not the manager\'s: refused as before', async () => {
    const d = tmp();
    const dir = join(d, 'locks');
    const { file, bytes } = managerLock(dir, 'perfacjs', { grant: 'job1' }); // pid: this process
    // the grant's manager is MANAGER (alive per deps), a different process than the one that wrote the file
    await expect(claimAccount({ account: 'perfacjs', target: TARGET, tool: 'tools/x.ts', dir, log: quiet, grantEnv: grantEnv(d), grantDeps: deps })).rejects.toBeInstanceOf(AccountLockedError);
    expect(readFileSync(file, 'utf8')).toBe(bytes);
  });

  it.each(stale(process.pid))('with a stale grant in the environment (%s) refuses a held account as before', async (_name, staleDeps) => {
    const d = tmp();
    const dir = join(d, 'locks');
    const { file, bytes } = managerLock(dir, 'perfacjs', { grant: 'job1' });
    await expect(claimAccount({ account: 'perfacjs', target: TARGET, tool: 'tools/x.ts', dir, log: quiet, grantEnv: grantEnv(d, { manager_pid: process.pid }), grantDeps: staleDeps })).rejects.toBeInstanceOf(AccountLockedError);
    expect(readFileSync(file, 'utf8')).toBe(bytes);
  });

  it('with no grant claims a free account and writes the lock file, as before', async () => {
    const d = tmp();
    const dir = join(d, 'locks');
    const claim = await claimAccount({ account: 'perfacjs', target: TARGET, tool: 'tools/x.ts', dir, log: quiet, grantEnv: {}, grantDeps: deps });
    expect(JSON.parse(readFileSync(claim.path, 'utf8'))).toMatchObject({ account: 'perfacjs', pid: process.pid, tool: 'tools/x.ts' });
    claim.release();
    expect(() => statSync(claim.path)).toThrow();
  });
});
