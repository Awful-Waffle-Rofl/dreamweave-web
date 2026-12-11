/**
 * Grants from an external scheduler (tools/lib/scheduler-grant.ts, runLive in tools/lib/perf-preflight.ts, claimAccount in tools/lib/account-lock.ts).
 *
 * A scheduler that runs a live tool hands it SIM_GRANT / SIM_GRANT_FILE. A tool that finds a grant covering the live locks or an account must not take
 * them a second time; a shell that still has the variables after the job ended (a stale grant), or a grant that does not demonstrably cover the locks,
 * must get exactly today's locked path. Every test runs in a temp directory with an injected environment, clock and pid check, and temp lock paths:
 * never the real /tmp locks, the real account-lock directory or process.env. The live-lock tests hold the temp flock with a REAL child `flock`.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', async (orig) => {
  const m = await orig<typeof import('node:child_process')>();
  return { ...m, spawnSync: vi.fn(m.spawnSync) };
});

import { grantCoversAccount, grantHoldsLiveLocks, readSchedulerGrant, type GrantDeps, type SchedulerGrant } from '../tools/lib/scheduler-grant.ts';
import { NOT_MEASURED, runLive, type HealthProbe, type LockOpts, type PreflightOpts, type Runner } from '../tools/lib/perf-preflight.ts';
import { AccountLockedError, __resetForTests, claimAccount, lockFileName, thisSide } from '../tools/lib/account-lock.ts';

const tmps: string[] = [];
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'sched-grant-')); tmps.push(d); return d; };
const children: ChildProcess[] = [];
afterAll(() => { for (const d of tmps) rmSync(d, { recursive: true, force: true }); });
afterEach(async () => {
  __resetForTests();
  // children this file started (and no others) are released here, even when a test failed before its own cleanup
  for (const c of children.splice(0)) {
    if (c.exitCode !== null || c.signalCode !== null) continue;
    try { c.stdin?.end(); } catch { /* closed */ }
    await new Promise<void>((r) => { const t = setTimeout(() => { try { if (c.pid) process.kill(-c.pid, 'SIGKILL'); } catch { /* gone */ } r(); }, 3000); c.once('exit', () => { clearTimeout(t); r(); }); });
  }
  vi.restoreAllMocks();
});

const NOW = Date.parse('2026-12-08T12:00:00Z');
const MANAGER = 4321;
const FUTURE = '2026-12-08T13:00:00.000Z';
const PAST = '2026-12-08T11:00:00.000Z';
const TOKEN = 'a'.repeat(32);
/** The scheduler's pid is alive, the clock is fixed; the flock probe is left to the real default unless a test injects one. */
const deps: GrantDeps = { now: () => NOW, pidAlive: (p) => p === MANAGER };

const baseGrant = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  v: 1, job: 'job-1', token: TOKEN, class: 'batch', machine: 'host-a', accounts: ['acct-a'], manager_pid: MANAGER,
  live_lock: null, vitest_lock: null, granted_at: '2026-12-08T11:50:00.000Z', expires_at: FUTURE, ...over,
});
/** Write a grant file in `d` and return the environment that names it. */
function grantEnv(d: string, over: Record<string, unknown> = {}, envOver: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const g = baseGrant(over);
  const file = join(d, 'job-1.json');
  writeFileSync(file, JSON.stringify(g));
  return { SIM_GRANT: `${String(g.job)}.${String(g.token)}`, SIM_GRANT_FILE: file, ...envOver } as NodeJS.ProcessEnv;
}
const validGrant = (over: Record<string, unknown> = {}): SchedulerGrant => {
  const r = readSchedulerGrant(grantEnv(tmp(), over), deps);
  if (!r.grant) throw new Error(`fixture grant is invalid: ${r.problem}`);
  return r.grant;
};
const writeVitestOwner = (vdir: string, pid: unknown): void => { mkdirSync(vdir, { recursive: true }); writeFileSync(join(vdir, 'owner.json'), JSON.stringify({ pid, cwd: '/x', started: 'now', holder: 'scheduler' })); };

/** Hold `flock <mode> <file>` in a real child until stdin closes. Resolves once the child printed LOCKED. */
async function holdFlock(file: string, shared: boolean): Promise<ChildProcess> {
  // detached: the wrapper, its sh and cat share one process group, so the cleanup below can kill the process that actually holds the fd, not just the wrapper
  const c = spawn('flock', [...(shared ? ['-s'] : []), file, 'sh', '-c', 'echo LOCKED; cat'], { stdio: ['pipe', 'pipe', 'ignore'], detached: true });
  children.push(c);
  await new Promise<void>((res, rej) => { c.stdout!.on('data', (b: Buffer) => { if (b.toString().includes('LOCKED')) res(); }); c.once('error', rej); c.once('exit', () => rej(new Error('flock child exited before LOCKED'))); });
  return c;
}
async function release(c: ChildProcess): Promise<void> {
  const done = new Promise<void>((r) => c.once('exit', () => r()));
  c.stdin!.end();
  await done;
}

// -- readSchedulerGrant ---------------------------------------------------------------------------------------------------------------------------

const BOOM = (): never => { throw new Error('IO was attempted'); };
const noIo: GrantDeps = { readFile: BOOM, now: BOOM, pidAlive: BOOM, flockHeld: BOOM };

describe('readSchedulerGrant', () => {
  it('neither variable set: no grant, no problem, and no IO of any kind (not even the default spawn)', () => {
    const spawnSyncMock = vi.mocked(spawnSync);
    spawnSyncMock.mockClear();
    expect(readSchedulerGrant({}, noIo)).toEqual({ grant: null, problem: null });
    expect(readSchedulerGrant({ SIM_GRANT: '', SIM_GRANT_FILE: '  ' }, noIo)).toEqual({ grant: null, problem: null });
    expect(readSchedulerGrant({}, {})).toEqual({ grant: null, problem: null });
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it('a valid grant: file v1, token matches and is 32 hex, not expired, scheduler pid alive', () => {
    const r = readSchedulerGrant(grantEnv(tmp()), deps);
    expect(r.grant).toMatchObject({ v: 1, job: 'job-1', class: 'batch', accounts: ['acct-a'], manager_pid: MANAGER });
  });

  it('reads the file through the injected readFile', () => {
    const env = { SIM_GRANT: `job-1.${TOKEN}`, SIM_GRANT_FILE: '/nowhere/job-1.json' };
    const r = readSchedulerGrant(env, { ...deps, readFile: (p) => { if (p !== '/nowhere/job-1.json') throw new Error('wrong path'); return JSON.stringify(baseGrant()); } });
    expect(r.grant?.job).toBe('job-1');
  });

  const invalid: Array<[string, (d: string) => NodeJS.ProcessEnv, RegExp]> = [
    ['only SIM_GRANT set', () => ({ SIM_GRANT: 'job-1.x' }), /only SIM_GRANT is set/],
    ['only SIM_GRANT_FILE set', (d) => { const e = grantEnv(d); delete e.SIM_GRANT; return e; }, /only SIM_GRANT_FILE is set/],
    ['file missing', (d) => ({ SIM_GRANT: 'job-1.x', SIM_GRANT_FILE: join(d, 'absent.json') }), /unreadable/],
    ['bad JSON', (d) => { const f = join(d, 'bad.json'); writeFileSync(f, '{"v": 1,'); return { SIM_GRANT: 'job-1.x', SIM_GRANT_FILE: f }; }, /unreadable/],
    ['not an object', (d) => { const f = join(d, 'arr.json'); writeFileSync(f, '[1]'); return { SIM_GRANT: 'job-1.x', SIM_GRANT_FILE: f }; }, /not a JSON object/],
    ['v 2', (d) => grantEnv(d, { v: 2 }), /version 2/],
    ['token mismatch', (d) => grantEnv(d, {}, { SIM_GRANT: `job-1.${'b'.repeat(32)}` }), /does not match/],
    ['job mismatch', (d) => grantEnv(d, {}, { SIM_GRANT: `job-2.${TOKEN}` }), /does not match/],
    ['token not 32 hex (file and variable agree)', (d) => grantEnv(d, { token: 'abc' }, { SIM_GRANT: 'job-1.abc' }), /32 hex/],
    ['expired', (d) => grantEnv(d, { expires_at: PAST }), /expired/],
    ['expires_at not a date', (d) => grantEnv(d, { expires_at: 'soon' }), /not a date/],
    ['scheduler pid dead', (d) => grantEnv(d, { manager_pid: 999999 }), /not alive/],
    ['malformed (unknown class)', (d) => grantEnv(d, { class: 'weird' }), /malformed/],
    ['malformed (accounts not strings)', (d) => grantEnv(d, { accounts: [1] }), /malformed/],
    ['malformed (pid not an integer)', (d) => grantEnv(d, { manager_pid: 1.5 }), /malformed/],
    ['malformed (pid 1, which is always alive)', (d) => grantEnv(d, { manager_pid: 1 }), /malformed/],
    ['malformed (pid 0)', (d) => grantEnv(d, { manager_pid: 0 }), /malformed/],
    ['malformed (live_lock a number)', (d) => grantEnv(d, { live_lock: 7 }), /malformed/],
  ];
  it.each(invalid)('invalid grant: %s', (_name, mk, why) => {
    const r = readSchedulerGrant(mk(tmp()), deps);
    expect(r.grant).toBeNull();
    expect((r as { problem: string | null }).problem).toMatch(why);
  });
});

// -- grantHoldsLiveLocks --------------------------------------------------------------------------------------------------------------------------

describe('grantHoldsLiveLocks', () => {
  it('batch: covered when live_lock is the file and a flock is held; the vitest lock is not looked at', () => {
    const d = tmp();
    const flock = join(d, 'live.lock');
    const g = validGrant({ class: 'batch', live_lock: flock });
    expect(grantHoldsLiveLocks(g, flock, join(d, 'v.lock'), { ...deps, flockHeld: () => true, readFile: BOOM })).toBeNull();
    expect(grantHoldsLiveLocks(validGrant({ class: 'soak', live_lock: flock }), flock, join(d, 'v.lock'), { ...deps, flockHeld: () => true, readFile: BOOM })).toBeNull();
  });

  it('refuses a live_lock that is another file or null, whatever the class', () => {
    const d = tmp();
    const flock = join(d, 'live.lock');
    for (const cls of ['batch', 'soak', 'exclusive']) {
      expect(grantHoldsLiveLocks(validGrant({ class: cls, live_lock: join(d, 'other.lock') }), flock, join(d, 'v'), { ...deps, flockHeld: () => true })).toMatch(/live_lock .*other\.lock is not /);
      expect(grantHoldsLiveLocks(validGrant({ class: cls, live_lock: null }), flock, join(d, 'v'), { ...deps, flockHeld: () => true })).toMatch(/live_lock null is not /);
    }
  });

  it('refuses when the flock is not held', () => {
    const d = tmp();
    const flock = join(d, 'live.lock');
    expect(grantHoldsLiveLocks(validGrant({ live_lock: flock }), flock, join(d, 'v'), { ...deps, flockHeld: () => false })).toBe(`lock ${flock} is not held shared`);
    expect(grantHoldsLiveLocks(validGrant({ class: 'exclusive', live_lock: flock }), flock, join(d, 'v'), { ...deps, flockHeld: () => false })).toBe(`lock ${flock} is not held exclusively`);
  });

  it('asks the probe for the mode the class holds the lock in: shared for batch and soak, exclusive for exclusive', () => {
    const d = tmp();
    const flock = join(d, 'live.lock');
    const vdir = join(d, 'v.lock');
    writeVitestOwner(vdir, MANAGER);
    const asked: string[] = [];
    const probe: GrantDeps = { ...deps, flockHeld: (_f, mode) => { asked.push(mode); return true; } };
    for (const cls of ['batch', 'soak', 'exclusive']) expect(grantHoldsLiveLocks(validGrant({ class: cls, live_lock: flock, vitest_lock: vdir }), flock, vdir, probe)).toBeNull();
    expect(asked).toEqual(['shared', 'shared', 'exclusive']);
  });

  it('the default probe, per mode, against real flocks: free 0,0 / shared 1,0 / exclusive 1,1; the probe never creates the file', async () => {
    const d = tmp();
    const flock = join(d, 'live.lock');
    const vdir = join(d, 'v.lock');
    writeVitestOwner(vdir, MANAGER);
    const batch = validGrant({ class: 'batch', live_lock: flock });
    const soak = validGrant({ class: 'soak', live_lock: flock });
    const excl = validGrant({ class: 'exclusive', live_lock: flock, vitest_lock: vdir });
    const covered = (g: SchedulerGrant): boolean => grantHoldsLiveLocks(g, flock, vdir, deps) === null;
    const all = (): boolean[] => [covered(batch), covered(soak), covered(excl)];
    expect(all()).toEqual([false, false, false]); // no lock file at all
    expect(existsSync(flock)).toBe(false);
    writeFileSync(flock, '');
    expect(all()).toEqual([false, false, false]); // file exists, nobody holds it
    let holder = await holdFlock(flock, true);
    expect(all()).toEqual([true, true, false]); // held shared: a batch or soak grant is covered, an exclusive grant is not
    await release(holder);
    expect(all()).toEqual([false, false, false]); // released again
    holder = await holdFlock(flock, false);
    expect(all()).toEqual([false, false, true]); // held exclusively: only an exclusive grant is covered
    expect(grantHoldsLiveLocks(batch, flock, vdir, deps)).toBe(`lock ${flock} is not held shared`);
    expect(grantHoldsLiveLocks(excl, flock, vdir, deps)).toBeNull();
    await release(holder);
    expect(all()).toEqual([false, false, false]);
  });

  describe('the default probe: only the exact exit codes count (spawnSync faked)', () => {
    const probeFor = (statuses: Array<number | null>, cls: string): { why: string | null; calls: unknown[][] } => {
      const d = tmp();
      const flock = join(d, 'live.lock');
      const vdir = join(d, 'v.lock');
      writeVitestOwner(vdir, MANAGER);
      writeFileSync(flock, '');
      const m = vi.mocked(spawnSync);
      m.mockClear();
      for (const status of statuses) m.mockReturnValueOnce({ status } as never);
      const why = grantHoldsLiveLocks(validGrant({ class: cls, live_lock: flock, vitest_lock: vdir }), flock, vdir, deps);
      return { why, calls: m.mock.calls.map((c) => [c[0], c[1], (c[2] as { timeout?: number }).timeout]) };
    };
    it('runs the exclusive probe, then the shared probe, each with the 10 s timeout', () => {
      const r = probeFor([1, 0], 'batch');
      expect(r.why).toBeNull();
      expect(r.calls).toEqual([['flock', ['-n', expect.stringMatching(/live\.lock$/), 'true'], 10_000], ['flock', ['-n', '-s', expect.stringMatching(/live\.lock$/), 'true'], 10_000]]);
    });
    it.each([
      ['batch', [0], 'the lock was free (exclusive probe 0)'],
      ['batch', [null], 'the first probe could not run (flock missing or a spawn error)'],
      ['batch', [2], 'the first probe failed another way'],
      ['batch', [1, 1], 'held exclusively'],
      ['batch', [1, null], 'the shared probe timed out or could not run'],
      ['batch', [1, 2], 'the shared probe failed another way'],
      ['exclusive', [1, 0], 'held only shared'],
      ['exclusive', [1, null], 'the shared probe timed out or could not run'],
      ['exclusive', [1, 2], 'the shared probe failed another way'],
      ['exclusive', [0], 'the lock was free'],
      ['exclusive', [null], 'the first probe could not run'],
    ] as Array<[string, Array<number | null>, string]>)('%s grant, probe results %j (%s): not covered', (cls, statuses) => {
      expect(probeFor(statuses, cls).why).toMatch(/is not held (shared|exclusively)$/);
    });
    it('exclusive grant: 1,1 is covered', () => { expect(probeFor([1, 1], 'exclusive').why).toBeNull(); });
  });

  it('exclusive: also needs vitest_lock to be the directory and its owner.json to name the scheduler pid', () => {
    const d = tmp();
    const flock = join(d, 'live.lock');
    const vdir = join(d, 'v.lock');
    const held: GrantDeps = { ...deps, flockHeld: () => true };
    writeVitestOwner(vdir, MANAGER);
    expect(grantHoldsLiveLocks(validGrant({ class: 'exclusive', live_lock: flock, vitest_lock: vdir }), flock, vdir, held)).toBeNull();
    expect(grantHoldsLiveLocks(validGrant({ class: 'exclusive', live_lock: flock, vitest_lock: `${vdir}-x` }), flock, vdir, held)).toMatch(/vitest_lock .* is not /);
    expect(grantHoldsLiveLocks(validGrant({ class: 'exclusive', live_lock: flock, vitest_lock: null }), flock, vdir, held)).toMatch(/vitest_lock null is not /);
    writeVitestOwner(vdir, process.pid);
    expect(grantHoldsLiveLocks(validGrant({ class: 'exclusive', live_lock: flock, vitest_lock: vdir }), flock, vdir, held)).toMatch(/names pid .* not the scheduler pid/);
    rmSync(join(vdir, 'owner.json'));
    expect(grantHoldsLiveLocks(validGrant({ class: 'exclusive', live_lock: flock, vitest_lock: vdir }), flock, vdir, held)).toMatch(/no readable vitest lock owner/);
  });
});

describe('grantCoversAccount', () => {
  it('needs the account (any case) in the grant and the lock file to carry grant === job and pid === manager_pid', () => {
    const g = validGrant({ accounts: ['acct-a'] });
    expect(grantCoversAccount(g, 'Acct-A', { grant: 'job-1', pid: MANAGER })).toBe(true);
    expect(grantCoversAccount(g, 'acct-a', { grant: 'job-2', pid: MANAGER })).toBe(false);
    expect(grantCoversAccount(g, 'acct-a', { grant: 'job-1', pid: MANAGER + 1 })).toBe(false);
    expect(grantCoversAccount(g, 'acct-a', { grant: 'job-1' })).toBe(false);
    expect(grantCoversAccount(g, 'acct-a', {})).toBe(false);
    expect(grantCoversAccount(g, 'acct-a', null)).toBe(false);
    expect(grantCoversAccount(g, 'acct-a', 'text')).toBe(false);
    expect(grantCoversAccount(g, 'acct-b', { grant: 'job-1', pid: MANAGER })).toBe(false);
  });
});

// -- runLive ---------------------------------------------------------------------------------------------------------------------------------------

const SS_QUIET = 'State  Recv-Q Send-Q  Local Address:Port Peer Address:Port\nLISTEN 0      511         127.0.0.1:7717      0.0.0.0:*   \n';
interface Rig { lo: LockOpts & PreflightOpts; flock: string; vdir: string; lines: string[]; errs: string[]; runCalls: number; healthCalls: number }
function rig(d: string, env: NodeJS.ProcessEnv, grantDeps: GrantDeps = deps): Rig {
  const r: Rig = { flock: join(d, 'live.lock'), vdir: join(d, 'vitest.lock'), lines: [], errs: [], runCalls: 0, healthCalls: 0, lo: {} };
  const run: Runner = async (cmd, args) => {
    r.runCalls++;
    const ps = args[2] ?? '';
    const key = cmd === 'powershell.exe' ? (ps.includes('GetLastInputInfo') ? 'idle' : ps.includes('Get-NetTCPConnection') ? 'ports' : ps.includes('SessionId') ? 'session' : 'cpu') : cmd;
    const out: Record<string, string> = { idle: '5000.5\r\n', ports: '135\r\n445\r\n', session: '1\r\n1\r\n1\r\n', cpu: '12\r\n', 'tasklist.exe': 'INFO: No tasks are running which match the specified criteria.\r\n', ss: SS_QUIET };
    return { code: 0, stdout: out[key] ?? '' };
  };
  const health: HealthProbe = async () => { r.healthCalls++; return 1; };
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { r.errs.push(a.join(' ')); });
  r.lo = { flockFile: r.flock, vitestLockDir: r.vdir, waitSecs: 3, log: (l) => r.lines.push(l), run, health, host: 'main', idleMinSecs: 1200, grantEnv: env, grantDeps };
  return r;
}
const ignoredLines = (r: Rig): string[] => r.lines.filter((l) => l.startsWith('scheduler-grant: ignored'));
const grantLines = (r: Rig): string[] => r.lines.filter((l) => /scheduler-grant|external scheduler/.test(l));

/** What fn can see of the locks while it runs. */
interface Seen { flockFile: boolean; sidecarPid: unknown; vitestOwnerPid: unknown; accountWait: string | undefined; pf: unknown }
async function runObserved(r: Rig): Promise<{ code: number; seen: Seen | null }> {
  let seen: Seen | null = null;
  const code = await runLive(async (pf) => {
    let sidecarPid: unknown = 'none';
    try { sidecarPid = JSON.parse(readFileSync(`${r.flock}.holder`, 'utf8')).pid; } catch { /* none */ }
    let vitestOwnerPid: unknown = 'none';
    try { vitestOwnerPid = JSON.parse(readFileSync(join(r.vdir, 'owner.json'), 'utf8')).pid; } catch { /* none */ }
    seen = { flockFile: existsSync(r.flock), sidecarPid, vitestOwnerPid, accountWait: process.env.AC_ACCOUNT_WAIT, pf };
    return 0;
  }, r.lo);
  return { code, seen };
}
/** The run took today's locked path: it held the temp flock (its own sidecar names this process) and the vitest lock (owner.json names this process), set AC_ACCOUNT_WAIT=600, and ran the real preflight. */
function expectLockedPath(r: Rig, out: { code: number; seen: Seen | null }): void {
  expect(out.code).toBe(0);
  expect(out.seen).not.toBeNull();
  expect(out.seen!.flockFile).toBe(true);
  expect(out.seen!.sidecarPid).toBe(process.pid);
  expect(out.seen!.vitestOwnerPid).toBe(process.pid);
  expect(out.seen!.accountWait).toBe('600');
  expect(r.runCalls).toBeGreaterThan(0);
  expect((out.seen!.pf as { facts: { idleSecs: unknown } }).facts.idleSecs).not.toBeNull();
  expect(r.lines.join('\n')).not.toMatch(/external scheduler/);
}

describe('runLive without a usable grant takes the locked path', () => {
  it('no variables: unchanged, no IO for the grant, no grant line at all', async () => {
    const d = tmp();
    const r = rig(d, {}, noIo);
    const prev = process.env.AC_ACCOUNT_WAIT;
    delete process.env.AC_ACCOUNT_WAIT;
    try {
      expectLockedPath(r, await runObserved(r));
      expect(process.env.AC_ACCOUNT_WAIT).toBeUndefined();
    } finally { if (prev !== undefined) process.env.AC_ACCOUNT_WAIT = prev; }
    expect(grantLines(r)).toEqual([]);
    expect(existsSync(r.vdir)).toBe(false); // released afterwards
  }, 15_000);

  const fallbacks: Array<[string, (d: string, flock: string) => NodeJS.ProcessEnv, RegExp]> = [
    ['only SIM_GRANT set', () => ({ SIM_GRANT: `job-1.${TOKEN}` }), /only SIM_GRANT is set/],
    ['only SIM_GRANT_FILE set', (d, f) => { const e = grantEnv(d, { live_lock: f }); delete e.SIM_GRANT; return e; }, /only SIM_GRANT_FILE is set/],
    ['file missing', (d) => ({ SIM_GRANT: `job-1.${TOKEN}`, SIM_GRANT_FILE: join(d, 'absent.json') }), /unreadable/],
    ['bad JSON', (d) => { const f = join(d, 'bad.json'); writeFileSync(f, 'not json'); return { SIM_GRANT: `job-1.${TOKEN}`, SIM_GRANT_FILE: f }; }, /unreadable/],
    ['v 2', (d, f) => grantEnv(d, { v: 2, live_lock: f }), /version 2/],
    ['token mismatch', (d, f) => grantEnv(d, { live_lock: f }, { SIM_GRANT: `job-1.${'b'.repeat(32)}` }), /does not match/],
    ['expired', (d, f) => grantEnv(d, { live_lock: f, expires_at: PAST }), /expired/],
    ['scheduler pid dead', (d, f) => grantEnv(d, { live_lock: f, manager_pid: 999999 }), /not alive/],
  ];
  it.each(fallbacks)('%s: takes the temp flock and the vitest lock, runs preflight, logs one ignored line', async (_name, mk, why) => {
    const d = tmp();
    const r = rig(d, {});
    r.lo.grantEnv = mk(d, r.flock);
    expectLockedPath(r, await runObserved(r));
    expect(ignoredLines(r)).toHaveLength(1);
    expect(ignoredLines(r)[0]).toMatch(why);
    expect(existsSync(r.vdir)).toBe(false);
  }, 15_000);

  it.each(['batch', 'soak', 'exclusive'])('valid %s grant but the flock is not held: not covered, takes the locks itself and says why', async (cls) => {
    const d = tmp();
    const r = rig(d, {});
    writeFileSync(r.flock, ''); // the lock file exists, nobody holds it
    r.lo.grantEnv = grantEnv(d, { class: cls, live_lock: r.flock, vitest_lock: r.vdir });
    expectLockedPath(r, await runObserved(r));
    expect(ignoredLines(r)).toEqual([`scheduler-grant: ignored (lock ${r.flock} is not held ${cls === 'exclusive' ? 'exclusively' : 'shared'})`]);
  }, 15_000);

  it('valid batch grant, lock file absent: not covered, and the probe did not create it before the real flock did', async () => {
    const d = tmp();
    const r = rig(d, {});
    r.lo.grantEnv = grantEnv(d, { class: 'batch', live_lock: r.flock });
    expect(existsSync(r.flock)).toBe(false);
    expectLockedPath(r, await runObserved(r));
    expect(ignoredLines(r)).toEqual([`scheduler-grant: ignored (lock ${r.flock} is not held shared)`]);
  }, 15_000);

  it('live_lock names another file than the one in use, even while the real one is held: falls back (and waits for the real lock, then exit 10)', async () => {
    const d = tmp();
    const r = rig(d, {});
    r.lo.waitSecs = 0.5; // flock -w takes fractions: the holder keeps the lock past it either way
    r.lo.grantEnv = grantEnv(d, { class: 'batch', live_lock: join(d, 'elsewhere.lock') });
    const holder = await holdFlock(r.flock, true);
    let ran = false;
    const code = await runLive(async () => { ran = true; return 0; }, r.lo);
    await release(holder);
    expect(code).toBe(10);
    expect(ran).toBe(false);
    expect(r.runCalls).toBe(0);
    expect(ignoredLines(r)).toHaveLength(1);
    expect(ignoredLines(r)[0]).toMatch(/live_lock .*elsewhere\.lock is not /);
    expect(r.lines.join('\n')).toMatch(/live-lock: waiting for /);
    expect(r.lines.join('\n')).not.toMatch(/external scheduler/);
  }, 20_000);
});

describe('runLive: a hold in the wrong mode is not the scheduler\'s hold', () => {
  it.each(['batch', 'soak'])('%s grant over an EXCLUSIVE hold (an old-style tool): falls back to the locked path, waits, exit 10, never runs fn', async (cls) => {
    const d = tmp();
    const r = rig(d, {});
    r.lo.waitSecs = 0.5; // flock -w takes fractions: the holder keeps the lock past it either way
    r.lo.grantEnv = grantEnv(d, { class: cls, live_lock: r.flock });
    const holder = await holdFlock(r.flock, false);
    let ran = false;
    let code: number;
    try { code = await runLive(async () => { ran = true; return 0; }, r.lo); } finally { await release(holder); }
    expect(code).toBe(10);
    expect(ran).toBe(false);
    expect(r.runCalls).toBe(0);
    expect(ignoredLines(r)).toEqual([`scheduler-grant: ignored (lock ${r.flock} is not held shared)`]);
    expect(r.lines.join('\n')).toMatch(/live-lock: waiting for /);
    expect(r.lines.join('\n')).not.toMatch(/external scheduler/);
  }, 20_000);

  it('exclusive grant (owner.json names the scheduler) over a SHARED hold: falls back to the locked path, never runs fn', async () => {
    const d = tmp();
    const r = rig(d, {});
    r.lo.waitSecs = 0.5; // flock -w takes fractions: the holder keeps the lock past it either way
    writeVitestOwner(r.vdir, MANAGER);
    r.lo.grantEnv = grantEnv(d, { class: 'exclusive', live_lock: r.flock, vitest_lock: r.vdir });
    const holder = await holdFlock(r.flock, true);
    let ran = false;
    let code: number;
    try { code = await runLive(async () => { ran = true; return 0; }, r.lo); } finally { await release(holder); }
    expect(code).toBe(10);
    expect(ran).toBe(false);
    expect(r.runCalls).toBe(0);
    expect(ignoredLines(r)).toEqual([`scheduler-grant: ignored (lock ${r.flock} is not held exclusively)`]);
    expect(r.lines.join('\n')).not.toMatch(/external scheduler/);
  }, 20_000);
});

describe('runLive under a batch or soak grant that holds the live lock', () => {
  it.each(['batch', 'soak'])('%s: fn runs without the locks, without preflight and with NOT_MEASURED', async (cls) => {
    const d = tmp();
    const r = rig(d, {}, deps); // the real flock probe
    r.lo.grantEnv = grantEnv(d, { class: cls, live_lock: r.flock });
    const holder = await holdFlock(r.flock, true); // the scheduler's SHARED hold
    const prev = process.env.AC_ACCOUNT_WAIT;
    process.env.AC_ACCOUNT_WAIT = '7';
    try {
      const out = await runObserved(r);
      expect(out.code).toBe(0);
      expect(out.seen!.pf).toEqual(NOT_MEASURED);
      expect(out.seen!.accountWait).toBe('7'); // not forced to 600
      expect(process.env.AC_ACCOUNT_WAIT).toBe('7');
      expect(out.seen!.sidecarPid).toBe('none'); // no sidecar written: the flock was never taken
      expect(out.seen!.vitestOwnerPid).toBe('none'); // no vitest lock taken
      expect(existsSync(r.vdir)).toBe(false);
    } finally { if (prev === undefined) delete process.env.AC_ACCOUNT_WAIT; else process.env.AC_ACCOUNT_WAIT = prev; await release(holder); }
    expect(r.runCalls).toBe(0); // the preflight runner stub is never called
    expect(r.healthCalls).toBe(0);
    expect(r.lines).toContain(`live-lock: held by an external scheduler (job job-1, class ${cls}); not taking it`);
    expect(r.lines.some((l) => /not run under a/.test(l))).toBe(true);
    expect(r.lines.join('\n')).not.toMatch(/live-lock: waiting|live-lock: acquired/);
    expect(ignoredLines(r)).toEqual([]);
    // the lock the scheduler held was never touched: nothing else was written beside it
    expect(existsSync(`${r.flock}.holder`)).toBe(false);
  }, 20_000);

  it('returns fn\'s exit code, and a fresh NOT_MEASURED copy each time (a tool that edits it cannot poison the next)', async () => {
    const d = tmp();
    const r = rig(d, {});
    r.lo.grantEnv = grantEnv(d, { class: 'batch', live_lock: r.flock });
    const holder = await holdFlock(r.flock, true);
    try {
      let first: { facts: { idleSecs: unknown }; reasons: string[] } | null = null;
      expect(await runLive(async (pf) => { first = pf as never; pf.reasons.push('x'); pf.facts.idleSecs = 9; return 7; }, r.lo)).toBe(7);
      expect(first).not.toBeNull();
      expect(await runLive(async (pf) => { expect(pf).toEqual(NOT_MEASURED); return 0; }, r.lo)).toBe(0);
      expect(NOT_MEASURED.reasons).toEqual([]);
      expect(NOT_MEASURED.facts.idleSecs).toBeNull();
    } finally { await release(holder); }
  }, 20_000);

  it('NOT_MEASURED: ok, no reasons, no errors, every fact null', () => {
    expect(NOT_MEASURED.ok).toBe(true);
    expect(NOT_MEASURED.reasons).toEqual([]);
    expect(NOT_MEASURED.errors).toEqual([]);
    for (const v of Object.values(NOT_MEASURED.facts)) expect(v).toBeNull();
  });

  it('a batch grant never self-deadlocks on the scheduler\'s own hold: the run finishes well inside the lock wait', async () => {
    const d = tmp();
    const r = rig(d, {});
    r.lo.waitSecs = 600; // a run that wrongly took the flock would wait this long behind the shared hold
    r.lo.grantEnv = grantEnv(d, { class: 'batch', live_lock: r.flock });
    const holder = await holdFlock(r.flock, true);
    const t0 = Date.now();
    try { expect(await runLive(async () => 0, r.lo)).toBe(0); } finally { await release(holder); }
    expect(Date.now() - t0).toBeLessThan(5000);
  }, 20_000);
});

describe('runLive under an exclusive grant', () => {
  it('flock held and owner.json names the scheduler: no locks taken, preflight runs, fn gets the measured result', async () => {
    const d = tmp();
    const r = rig(d, {});
    writeVitestOwner(r.vdir, MANAGER);
    const ownerBefore = readFileSync(join(r.vdir, 'owner.json'), 'utf8');
    r.lo.grantEnv = grantEnv(d, { class: 'exclusive', live_lock: r.flock, vitest_lock: r.vdir });
    const holder = await holdFlock(r.flock, false); // the scheduler's exclusive hold
    const prev = process.env.AC_ACCOUNT_WAIT;
    delete process.env.AC_ACCOUNT_WAIT;
    let out: { code: number; seen: Seen | null };
    try { out = await runObserved(r); } finally { await release(holder); if (prev !== undefined) process.env.AC_ACCOUNT_WAIT = prev; }
    expect(out.code).toBe(0);
    expect(r.runCalls).toBeGreaterThan(0); // preflight ran
    expect(r.healthCalls).toBeGreaterThan(0);
    expect((out.seen!.pf as { facts: { idleSecs: unknown } }).facts.idleSecs).not.toBeNull();
    expect(out.seen!.pf).not.toEqual(NOT_MEASURED);
    expect(out.seen!.sidecarPid).toBe('none');
    expect(out.seen!.accountWait).toBeUndefined(); // not set on the grant path
    expect(readFileSync(join(r.vdir, 'owner.json'), 'utf8')).toBe(ownerBefore); // the scheduler's vitest lock was neither taken over nor removed
    expect(r.lines).toContain('live-lock: held by an external scheduler (job job-1, class exclusive); not taking it');
    expect(ignoredLines(r)).toEqual([]);
    expect(existsSync(`${r.flock}.holder`)).toBe(false);
  }, 20_000);

  it('a covered exclusive run still honours a preflight skip (exit 10) and a preflight error (exit 2)', async () => {
    const d = tmp();
    const r = rig(d, {});
    writeVitestOwner(r.vdir, MANAGER);
    r.lo.grantEnv = grantEnv(d, { class: 'exclusive', live_lock: r.flock, vitest_lock: r.vdir });
    const holder = await holdFlock(r.flock, false);
    try {
      let ran = false;
      r.lo.health = async () => 3; // other bridge sessions: a skip reason
      expect(await runLive(async () => { ran = true; return 0; }, r.lo)).toBe(10);
      expect(r.errs.join('\n')).toMatch(/preflight: SKIP[\s\S]*other bridge session/);
      r.lo.health = async () => { throw new Error('probe broke'); };
      expect(await runLive(async () => { ran = true; return 0; }, r.lo)).toBe(2);
      expect(r.errs.join('\n')).toMatch(/preflight could not run/);
      expect(ran).toBe(false);
    } finally { await release(holder); }
  }, 20_000);

  it('owner.json names another pid: falls back to the locked path (waits for the held lock, exit 10), never runs fn', async () => {
    const d = tmp();
    const r = rig(d, {});
    r.lo.waitSecs = 0.5; // flock -w takes fractions: the holder keeps the lock past it either way
    writeVitestOwner(r.vdir, process.ppid); // a live pid that is not the scheduler's
    r.lo.grantEnv = grantEnv(d, { class: 'exclusive', live_lock: r.flock, vitest_lock: r.vdir });
    const holder = await holdFlock(r.flock, false);
    let ran = false;
    let code: number;
    try { code = await runLive(async () => { ran = true; return 0; }, r.lo); } finally { await release(holder); }
    expect(code).toBe(10);
    expect(ran).toBe(false);
    expect(r.runCalls).toBe(0);
    expect(ignoredLines(r)).toHaveLength(1);
    expect(ignoredLines(r)[0]).toMatch(/vitest lock owner .* names pid \d+, not the scheduler pid 4321/);
    expect(r.lines.join('\n')).not.toMatch(/external scheduler/);
  }, 20_000);

  it('vitest_lock names another directory than the one in use: falls back', async () => {
    const d = tmp();
    const r = rig(d, {});
    r.lo.waitSecs = 0.5; // flock -w takes fractions: the holder keeps the lock past it either way
    writeVitestOwner(r.vdir, MANAGER);
    r.lo.grantEnv = grantEnv(d, { class: 'exclusive', live_lock: r.flock, vitest_lock: join(d, 'elsewhere.lock') });
    const holder = await holdFlock(r.flock, false);
    let ran = false;
    let code: number;
    try { code = await runLive(async () => { ran = true; return 0; }, r.lo); } finally { await release(holder); }
    expect(code).toBe(10);
    expect(ran).toBe(false);
    expect(ignoredLines(r)[0]).toMatch(/grant vitest_lock .*elsewhere\.lock is not /);
  }, 20_000);

  it('an exclusive grant with no vitest_lock does not skip: the batch rule does not apply to it', async () => {
    const d = tmp();
    const r = rig(d, {});
    r.lo.waitSecs = 0.5; // flock -w takes fractions: the holder keeps the lock past it either way
    r.lo.grantEnv = grantEnv(d, { class: 'exclusive', live_lock: r.flock, vitest_lock: null });
    const holder = await holdFlock(r.flock, false);
    let ran = false;
    let code: number;
    try { code = await runLive(async () => { ran = true; return 0; }, r.lo); } finally { await release(holder); }
    expect(code).toBe(10);
    expect(ran).toBe(false);
    expect(ignoredLines(r)[0]).toMatch(/grant vitest_lock null is not /);
  }, 20_000);
});

// -- claimAccount ----------------------------------------------------------------------------------------------------------------------------------

describe('claimAccount under a grant', () => {
  const TARGET = 'target-a';
  const quiet = (): void => undefined;
  /** The scheduler's lock file carries this process's pid (a live pid on this side, so the file is not stale), so here the scheduler IS this process. */
  const cdeps: GrantDeps = { ...deps, pidAlive: (p) => p === process.pid };
  const files = (dir: string): string[] => readdirSync(dir).sort();
  /** The scheduler's own lock file for (TARGET, account): a fresh holder-shaped record plus the grant field. */
  function schedulerLock(dir: string, account: string, extra: Record<string, unknown>): { file: string; bytes: string } {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, lockFileName(TARGET, account));
    const bytes = JSON.stringify({ v: 1, nonce: 'scheduler-nonce', pid: process.pid, side: thisSide(), host: hostname(), tool: 'scheduler job', account, target: TARGET, startedAt: new Date().toISOString(), ...extra });
    writeFileSync(file, bytes);
    return { file, bytes };
  }
  const claim = (d: string, dir: string, account: string, env: NodeJS.ProcessEnv, gd: GrantDeps = cdeps) => claimAccount({ account, target: TARGET, tool: 'tools/x.ts', dir, log: quiet, grantEnv: env, grantDeps: gd });

  it('covered: writes nothing (file bytes, mtime and the directory listing are untouched) and release() does nothing', async () => {
    const d = tmp();
    const dir = join(d, 'locks');
    const { file, bytes } = schedulerLock(dir, 'acct-a', { grant: 'job-1' });
    const mtime = statSync(file).mtimeMs;
    const listing = files(dir);
    const c = await claim(d, dir, 'acct-a', grantEnv(d, { manager_pid: process.pid }));
    expect(c.path).toBe(file);
    expect(readFileSync(file, 'utf8')).toBe(bytes);
    c.release();
    c.release();
    expect(readFileSync(file, 'utf8')).toBe(bytes);
    expect(statSync(file).mtimeMs).toBe(mtime);
    expect(files(dir)).toEqual(listing); // no clock probe, no guard file
  });

  it('covered: a second claim of the same account in this process is covered too (nothing was registered as held)', async () => {
    const d = tmp();
    const dir = join(d, 'locks');
    const { file, bytes } = schedulerLock(dir, 'acct-a', { grant: 'job-1' });
    const env = grantEnv(d, { manager_pid: process.pid });
    const a = await claim(d, dir, 'acct-a', env);
    const b = await claim(d, dir, 'acct-a', env);
    a.release(); b.release();
    expect(readFileSync(file, 'utf8')).toBe(bytes);
  });

  it('account not listed in the grant: refused as before', async () => {
    const d = tmp();
    const dir = join(d, 'locks');
    const { file, bytes } = schedulerLock(dir, 'acct-b', { grant: 'job-1' });
    await expect(claim(d, dir, 'acct-b', grantEnv(d, { manager_pid: process.pid }))).rejects.toBeInstanceOf(AccountLockedError);
    expect(readFileSync(file, 'utf8')).toBe(bytes);
  });

  it('lock file without the grant field, or with another job\'s: refused as before', async () => {
    const d = tmp();
    const dir = join(d, 'locks');
    const env = grantEnv(d, { manager_pid: process.pid });
    schedulerLock(dir, 'acct-a', {});
    await expect(claim(d, dir, 'acct-a', env)).rejects.toBeInstanceOf(AccountLockedError);
    schedulerLock(dir, 'acct-a', { grant: 'job-2' });
    await expect(claim(d, dir, 'acct-a', env)).rejects.toBeInstanceOf(AccountLockedError);
  });

  it('lock file whose pid is not the grant\'s scheduler pid: refused as before', async () => {
    const d = tmp();
    const dir = join(d, 'locks');
    const { file, bytes } = schedulerLock(dir, 'acct-a', { grant: 'job-1' }); // pid: this process
    await expect(claim(d, dir, 'acct-a', grantEnv(d), deps)).rejects.toBeInstanceOf(AccountLockedError); // the grant's scheduler is MANAGER
    expect(readFileSync(file, 'utf8')).toBe(bytes);
  });

  it('a listed account whose lock file is absent: not covered, claims normally and writes its own file', async () => {
    const d = tmp();
    const dir = join(d, 'locks');
    const c = await claim(d, dir, 'acct-a', grantEnv(d, { manager_pid: process.pid }));
    expect(JSON.parse(readFileSync(c.path, 'utf8'))).toMatchObject({ account: 'acct-a', pid: process.pid, tool: 'tools/x.ts' });
    c.release();
    expect(existsSync(c.path)).toBe(false);
  });

  it.each([
    ['expired', { ...deps, now: () => NOW + 2 * 3600_000, pidAlive: (p: number) => p === process.pid }],
    ['scheduler pid dead', { ...deps, pidAlive: () => false }],
  ] as Array<[string, GrantDeps]>)('stale grant (%s): a held account is refused as before', async (_name, staleDeps) => {
    const d = tmp();
    const dir = join(d, 'locks');
    const { file, bytes } = schedulerLock(dir, 'acct-a', { grant: 'job-1' });
    await expect(claim(d, dir, 'acct-a', grantEnv(d, { manager_pid: process.pid }), staleDeps)).rejects.toBeInstanceOf(AccountLockedError);
    expect(readFileSync(file, 'utf8')).toBe(bytes);
  });

  it('no variables: claims a free account and writes the lock file, with no grant IO', async () => {
    const d = tmp();
    const dir = join(d, 'locks');
    const c = await claim(d, dir, 'acct-a', {}, noIo);
    expect(JSON.parse(readFileSync(c.path, 'utf8'))).toMatchObject({ account: 'acct-a', pid: process.pid, tool: 'tools/x.ts' });
    c.release();
    expect(existsSync(c.path)).toBe(false);
  });
});
