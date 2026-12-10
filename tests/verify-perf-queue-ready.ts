/**
 * The live perf tools inside a scheduler job (the queue): what changes there, and that nothing changes outside one.
 *
 * Covered, all by running the code with an injected environment, never by reading source text:
 *  - queueContext / queueStaffRefusal / queueCharacterName (tools/lib/queue-context.ts) and the game-session pieces that use them (assertStaffAccount, characterToCreate);
 *  - refuseAttach under a grant (tools/lib/perf-measure-lib.ts);
 *  - runLive's advisory host checks under an EXCLUSIVE grant (tools/lib/perf-preflight.ts): a host that cannot run the main PC's session checks is not refused, a reading
 *    that is found still skips, and with no grant nothing changed;
 *  - perf-crowd-restore's default skip of a scenario that changed nothing and its handling of a prep-only scenario;
 *  - perf-with-restore (tools/perf-with-restore.ts): restore always runs, exit-code rule, retries.
 * Every grant is a real file in a temp directory naming this process as the scheduler (alive), with a far-future expiry; the preflight commands are stubs.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { LOGIN_REFUSED_RE, queueCharacterName, queueContext, queueStaffRefusal } from '../tools/lib/queue-context.ts';
import { assertStaffAccount, characterToCreate, loginRefusal, loginStallDiagnostic } from '../tools/lib/game-session.ts';
import { PERF_ACCOUNT, PERF_CHARACTER, ACCOUNT_SETUP_EXIT } from '../tools/lib/account-lock.ts';
import { refuseAttach } from '../tools/lib/perf-measure-lib.ts';
import { SCHEDULER_ADVISORY_CHECKS, runLive, type HealthProbe, type LockOpts, type PreflightOpts, type Runner } from '../tools/lib/perf-preflight.ts';
import { dropUnrestorable, parseRestoreArgs, restoreSession } from '../tools/perf-crowd-restore.ts';
import { EXIT_RESTORE_FAILED, parseWithRestoreArgs, restoreArgs, withRestore, type WithRestoreDeps } from '../tools/perf-with-restore.ts';
import { loadScenario, sceneFlagFor, type PerfScenario } from '../tools/lib/perf-scenario.ts';
import { cmdScene } from '../tools/perf-scenario.ts';

const tmps: string[] = [];
const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'queue-ready-')); tmps.push(d); return d; };
afterAll(() => { for (const d of tmps) rmSync(d, { recursive: true, force: true }); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const TOKEN = 'c'.repeat(32);
const FAR = '2099-01-01T00:00:00.000Z';
/** A grant file in `d` naming THIS process as the scheduler (so the real liveness check passes) and the env that points at it. */
function grantEnv(d: string, over: Record<string, unknown> = {}, env: Record<string, string> = {}): NodeJS.ProcessEnv {
  const g = { v: 1, job: 'job-q1', token: TOKEN, class: 'exclusive', machine: 'box-x', accounts: ['acct-q'], manager_pid: process.pid, live_lock: null, vitest_lock: null, expires_at: FAR, ...over };
  const file = join(d, 'job-q1.json');
  writeFileSync(file, JSON.stringify(g));
  return { SIM_GRANT: `${String(g.job)}.${String(g.token)}`, SIM_GRANT_FILE: file, SIM_MACHINE: 'box-x', SIM_JOB: String(g.job), ...env } as NodeJS.ProcessEnv;
}
const exitThrows = (): ReturnType<typeof vi.spyOn> => vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${String(code)}`); }) as never);
const stubErr = (): string[] => { const out: string[] = []; vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { out.push(a.join(' ')); }); return out; };

describe('queueContext', () => {
  it('no SIM_* variable: null, and the file system is never touched', () => {
    const boom = (): never => { throw new Error('IO'); };
    expect(queueContext({}, { readFile: boom, now: boom, pidAlive: boom })).toBeNull();
    expect(queueContext({ AC_ATTACH: 'http://127.0.0.1:9' }, { readFile: boom })).toBeNull();
  });
  it('a valid grant: the job, the machine from SIM_MACHINE and the class', () => {
    expect(queueContext(grantEnv(tmp()))).toEqual({ job: 'job-q1', machine: 'box-x', cls: 'exclusive' });
    expect(queueContext(grantEnv(tmp(), { class: 'batch' }, { SIM_MACHINE: '' }))).toEqual({ job: 'job-q1', machine: null, cls: 'batch' });
  });
  it('a stale grant (expired, dead scheduler, token mismatch, missing file) is not a queue run', () => {
    expect(queueContext(grantEnv(tmp(), { expires_at: '2000-01-01T00:00:00.000Z' }))).toBeNull();
    expect(queueContext(grantEnv(tmp(), { manager_pid: 999999 }))).toBeNull();
    expect(queueContext(grantEnv(tmp(), {}, { SIM_GRANT: `job-q1.${'d'.repeat(32)}` }))).toBeNull();
    expect(queueContext({ SIM_GRANT: `job-q1.${TOKEN}`, SIM_GRANT_FILE: join(tmp(), 'absent.json') })).toBeNull();
  });
});

describe('queueCharacterName', () => {
  it.each([
    ['quiller', 'Quiller Bench'],
    ['fam01', 'Fam Zeroone Bench'],
    ['fam12', 'Fam Onetwo Bench'],
    ['Tessel', 'Tessel Bench'],
    ['ab', 'Queue Bench'],
    ['x-y_z9', 'Xyz Nine Bench'],
  ])('%s -> %s', (acct, name) => { expect(queueCharacterName(acct)).toBe(name); });
  it('family accounts get different names and every name is letters and single spaces only', () => {
    const names = ['fam01', 'fam02', 'fam03', 'fam04'].map(queueCharacterName);
    expect(new Set(names).size).toBe(4);
    for (const n of names) expect(n).toMatch(/^[A-Za-z]+( [A-Za-z]+)*$/);
  });
});

describe('characterToCreate (which character a login creates when the account has none)', () => {
  const inQueue = (): NodeJS.ProcessEnv => grantEnv(tmp());
  it('an explicit choice always wins', () => { expect(characterToCreate('perf', 'Chosen', 'acct-q', inQueue())).toBe('Chosen'); });
  it('the perf account keeps PERF_CHARACTER, in or out of a queue job', () => {
    expect(characterToCreate('perf', undefined, PERF_ACCOUNT, {})).toBe(PERF_CHARACTER);
    expect(characterToCreate('perf', undefined, PERF_ACCOUNT, inQueue())).toBe(PERF_CHARACTER);
  });
  it('another account gets a derived name ONLY inside a queue job; outside one nothing is created (today\'s behaviour)', () => {
    expect(characterToCreate('perf', undefined, 'acct-q', inQueue())).toBe('Acctq Bench');
    expect(characterToCreate('perf', undefined, 'acct-q', {})).toBeUndefined();
    expect(characterToCreate('perf', undefined, 'acct-q', grantEnv(tmp(), { expires_at: '2000-01-01T00:00:00.000Z' }))).toBeUndefined();
    expect(characterToCreate('shared', undefined, 'acct-q', inQueue())).toBeUndefined();
    expect(characterToCreate('perf', undefined, null, inQueue())).toBeUndefined();
  });
});

describe('assertStaffAccount: a granted account that is not staff', () => {
  const fakePage = (staff: boolean | null): never => ({ evaluate: async () => staff }) as never;
  it('inside a queue job: exit 78 with the queue-account-refused marker naming the account, machine and job; the browser is closed', async () => {
    const d = tmp();
    for (const [k, v] of Object.entries(grantEnv(d))) vi.stubEnv(k, v as string);
    const errs = stubErr();
    const exit = exitThrows();
    const close = vi.fn(async () => undefined);
    await expect(assertStaffAccount(fakePage(false), 'acct-q', { close } as never)).rejects.toThrow(`exit ${ACCOUNT_SETUP_EXIT}`);
    expect(exit).toHaveBeenCalledWith(78);
    expect(close).toHaveBeenCalled();
    const text = errs.join('\n');
    expect(text.split('\n')[0]).toBe('queue-account-refused: reason=not-staff account=acct-q machine=box-x job=job-q1');
    expect(text).toMatch(/queue job job-q1 on box-x/);
    expect(text).toMatch(/Nothing ran/);
    expect(text).toMatch(/set-accountaccess acct-q 4/);
  });
  it('outside a queue job: the same exit code with the plain account-setup text and no marker', async () => {
    for (const k of ['SIM_GRANT', 'SIM_GRANT_FILE']) vi.stubEnv(k, '');
    const errs = stubErr();
    exitThrows();
    await expect(assertStaffAccount(fakePage(false), 'acct-q')).rejects.toThrow('exit 78');
    expect(errs.join('\n')).toMatch(/^account-setup: account 'acct-q' is not Developer or Admin/);
    expect(errs.join('\n')).not.toMatch(/queue-account-refused/);
  });
  it('a staff account (true) and an unreadable one (null) do not exit, in or out of a queue job', async () => {
    for (const [k, v] of Object.entries(grantEnv(tmp()))) vi.stubEnv(k, v as string);
    const errs = stubErr();
    const exit = exitThrows();
    await assertStaffAccount(fakePage(true), 'acct-q');
    await assertStaffAccount(fakePage(null), 'acct-q');
    expect(exit).not.toHaveBeenCalled();
    expect(errs.join('\n')).not.toMatch(/queue-account-refused/);
  });
  it('queueStaffRefusal names the exit code the tools use', () => {
    expect(queueStaffRefusal('a', { job: 'j', machine: null, cls: 'exclusive' })).toMatch(/machine=unknown job=j/);
    expect(ACCOUNT_SETUP_EXIT).toBe(78);
  });
});

describe('refuseAttach', () => {
  const env = (d: string): NodeJS.ProcessEnv => grantEnv(d, {}, { AC_ATTACH: 'http://127.0.0.1:9' });
  it('no grant: AC_ATTACH or --attach still exits 1 (today)', () => {
    const exit = exitThrows(); const errs = stubErr();
    expect(() => refuseAttach('t', [], { AC_ATTACH: 'http://127.0.0.1:9' })).toThrow('exit 1');
    expect(() => refuseAttach('t', ['--attach'], {})).toThrow('exit 1');
    expect(exit).toHaveBeenCalledTimes(2);
    expect(errs[0]).toMatch(/not launched with --mute-audio/);
  });
  it('no AC_ATTACH and no flag: returns', () => { exitThrows(); expect(() => refuseAttach('t', [], {})).not.toThrow(); });
  it('a valid grant and only AC_ATTACH (the scheduler\'s muted browser): returns and says the tool ignores it', () => {
    exitThrows(); const errs = stubErr();
    expect(() => refuseAttach('t', [], env(tmp()))).not.toThrow();
    expect(errs.join('\n')).toMatch(/scheduler's job and is muted; this tool launches its own muted Chromium and ignores it/);
  });
  it('a valid grant but an explicit --attach flag: still exits 1 (the caller chose a browser)', () => {
    exitThrows(); stubErr();
    expect(() => refuseAttach('t', ['--attach', 'http://127.0.0.1:9'], env(tmp()))).toThrow('exit 1');
  });
  it('a stale grant does not unlock AC_ATTACH', () => {
    exitThrows(); stubErr();
    expect(() => refuseAttach('t', [], grantEnv(tmp(), { expires_at: '2000-01-01T00:00:00.000Z' }, { AC_ATTACH: 'http://127.0.0.1:9' }))).toThrow('exit 1');
  });
});

// -- runLive: advisory host checks under an exclusive grant ---------------------------------------------------------------------------------------

const SS_QUIET = 'State  Recv-Q Send-Q  Local Address:Port Peer Address:Port\nLISTEN 0      511         127.0.0.1:7717      0.0.0.0:*   \n';
interface Rig { lo: LockOpts & PreflightOpts; lines: string[]; errs: string[]; vdir: string }
/** A host whose main-PC session checks fail the way a standard user in session 0 does (exit 1, empty output), unless `healthy`. `ssFails` breaks a non-advisory check. */
function rig(d: string, o: { healthy?: boolean; acclient?: boolean; ssFails?: boolean; hang?: string; grant?: Record<string, unknown> | null } = {}): Rig {
  const r: Rig = { lines: [], errs: [], vdir: join(d, 'vitest.lock'), lo: {} };
  const flock = join(d, 'live.lock');
  const run: Runner = async (cmd, args) => {
    const ps = args[2] ?? '';
    if (o.hang && cmd === o.hang) return new Promise(() => {}); // a command that never answers
    if (cmd === 'ss') return o.ssFails ? { code: 1, stdout: '' } : { code: 0, stdout: SS_QUIET };
    if (cmd === 'tasklist.exe') {
      if (!o.healthy) return { code: 1, stdout: '' };
      return { code: 0, stdout: o.acclient ? 'Image Name   PID\r\nacclient.exe   123 Console\r\n' : 'INFO: No tasks are running which match the specified criteria.\r\n' };
    }
    if (cmd !== 'powershell.exe') return { code: 0, stdout: '' };
    if (ps.includes('GetLastInputInfo')) return { code: 0, stdout: '5000.5\r\n' };
    if (ps.includes('Get-NetTCPConnection')) return o.healthy ? { code: 0, stdout: '135\r\n445\r\n' } : { code: 1, stdout: '' };
    if (ps.includes('SessionId')) return o.healthy ? { code: 0, stdout: '1\r\n1\r\n1\r\n' } : { code: 0, stdout: '6\r\n6\r\n0\r\n' };
    return { code: 0, stdout: '12\r\n' };
  };
  const health: HealthProbe = async () => 'down';
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { r.errs.push(a.join(' ')); });
  const grant = o.grant === null ? {} : grantEnv(d, { class: 'exclusive', live_lock: flock, vitest_lock: r.vdir, ...(o.grant ?? {}) });
  // The scheduler's hold is claimed by injection (the real flock probe is covered by verify-scheduler-grant.ts); its vitest owner.json names the scheduler.
  if (o.grant !== null) {
    mkdirSync(r.vdir, { recursive: true });
    writeFileSync(join(r.vdir, 'owner.json'), JSON.stringify({ pid: process.pid, cwd: '/x', started: 'now', holder: 'scheduler' }));
  }
  r.lo = { flockFile: flock, vitestLockDir: r.vdir, waitSecs: 2, log: (l) => r.lines.push(l), run, health, host: 'main', idleMinSecs: 1200, grantEnv: grant, grantDeps: { flockHeld: () => true } };
  return r;
}

describe('runLive under an exclusive grant: the main PC\'s session checks are advisory', () => {
  it('a host that cannot run the session, tasklist and port checks still runs the tool, and records which checks were unavailable', async () => {
    const r = rig(tmp());
    let seen: unknown = null;
    const code = await runLive(async (pf) => { seen = pf; return 0; }, r.lo);
    expect(code).toBe(0);
    const pf = seen as { ok: boolean; reasons: string[]; errors: string[]; facts: { advisoryUnavailable?: string[]; idleSecs: number | null } };
    expect(pf.ok).toBe(true);
    expect(pf.errors).toEqual([]);
    expect([...pf.facts.advisoryUnavailable!].sort()).toEqual([...SCHEDULER_ADVISORY_CHECKS].sort());
    expect(pf.facts.idleSecs).toBe(5000.5); // the idle reading still ran
    expect(r.lines.some((l) => /scheduler-granted exclusive run; .* are advisory here/.test(l))).toBe(true);
    expect(r.lines.filter((l) => /UNAVAILABLE on this host/.test(l))).toHaveLength(3);
    expect(r.lines.some((l) => /external scheduler/.test(l))).toBe(true);
  });
  it('a healthy host (the main PC): the checks run normally and none is reported unavailable', async () => {
    const r = rig(tmp(), { healthy: true });
    let facts: { advisoryUnavailable?: string[]; acclientProcesses: number | null } | null = null;
    expect(await runLive(async (pf) => { facts = pf.facts; return 0; }, r.lo)).toBe(0);
    expect(facts!.advisoryUnavailable).toBeUndefined();
    expect(facts!.acclientProcesses).toBe(0);
  });
  it('an advisory check that RUNS and finds acclient.exe still skips the run (exit 10), and fn never runs', async () => {
    const r = rig(tmp(), { healthy: true, acclient: true });
    let ran = false;
    expect(await runLive(async () => { ran = true; return 0; }, r.lo)).toBe(10);
    expect(ran).toBe(false);
    expect(r.errs.join('\n')).toMatch(/acclient\.exe is running/);
  });
  it('an advisory check that HANGS (never answers) past the overall cap is unavailable too, not a preflight error; a hung ss still is one', async () => {
    const a = rig(tmp(), { healthy: true, hang: 'tasklist.exe' });
    a.lo.overallMs = 400; a.lo.timeoutMs = 2000;
    let facts: { advisoryUnavailable?: string[] } | null = null;
    expect(await runLive(async (pf) => { facts = pf.facts; return 0; }, a.lo)).toBe(0);
    expect(facts!.advisoryUnavailable).toEqual(['acclient.exe check']);
    const b = rig(tmp(), { healthy: true, hang: 'ss' });
    b.lo.overallMs = 400; b.lo.timeoutMs = 2000;
    let ran = false;
    expect(await runLive(async () => { ran = true; return 0; }, b.lo)).toBe(2);
    expect(ran).toBe(false);
    expect(b.errs.join('\n')).toMatch(/ss port check: preflight overall cap/);
  }, 15_000);
  it('a check that is not advisory still fails closed: ss failing is exit 2 and fn never runs', async () => {
    const r = rig(tmp(), { ssFails: true });
    let ran = false;
    expect(await runLive(async () => { ran = true; return 0; }, r.lo)).toBe(2);
    expect(ran).toBe(false);
    expect(r.errs.join('\n')).toMatch(/ss port check: ss -ltn exited 1/);
  });
  it('the bridge health check probes the JOB\'s own bridge (AC_BRIDGE), not the fixed main-PC port, and counts its sessions', async () => {
    const { WebSocketServer } = await import('ws');
    const seen: string[] = [];
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((res) => wss.once('listening', () => res()));
    wss.on('connection', (c) => c.on('message', (m) => { seen.push(String(m)); c.send(JSON.stringify({ sessions: 3 })); }));
    try {
      const port = (wss.address() as { port: number }).port;
      const d = tmp();
      const r = rig(d);
      delete r.lo.health; // the real probe, aimed by AC_BRIDGE
      r.lo.grantEnv = { ...(r.lo.grantEnv as NodeJS.ProcessEnv), AC_BRIDGE: `ws://127.0.0.1:${port}` };
      let facts: { bridgeSessions: unknown; otherSessions: unknown } | null = null;
      let code = -1;
      code = await runLive(async (pf) => { facts = pf.facts; return 0; }, r.lo);
      // 3 sessions on the job's own bridge: the probe's own is one, so two are other tools on this slot: a skip reason
      expect(seen).toEqual(['health']);
      expect(code).toBe(10);
      expect(facts).toBeNull();
      expect(r.errs.join('\n')).toMatch(/2 other bridge session\(s\) open/);
    } finally { await new Promise<void>((res) => wss.close(() => res())); }
  }, 15_000);
  it('WITHOUT a grant the same failing host is exit 2 (the advisory rule is the grant\'s, never a default)', async () => {
    const d = tmp();
    const r = rig(d, { grant: null });
    r.lo.grantEnv = {};
    let ran = false;
    expect(await runLive(async () => { ran = true; return 0; }, r.lo)).toBe(2);
    expect(ran).toBe(false);
    expect(r.errs.join('\n')).toMatch(/preflight could not run/);
    expect(r.errs.join('\n')).toMatch(/session check/);
  }, 15_000);
});

// -- perf-crowd-restore ----------------------------------------------------------------------------------------------------------------------------

describe('perf-crowd-restore: a scenario with nothing to restore is skipped, not refused', () => {
  const plain = { name: 'plain', population: { mode: 'live' }, teleport: '@teleloc 0x1', heading: 0 } as unknown as PerfScenario;
  const prepOnly = { ...plain, name: 'prepped', prep: ['@attackable off'] } as PerfScenario;
  const load = (n: string): PerfScenario => (n === 'plain' ? plain : prepOnly);
  it('with and without --skip-unrestorable the plain scenario is dropped and, alone, skips the login', () => {
    for (const flag of [[], ['--skip-unrestorable']]) {
      const r = dropUnrestorable(parseRestoreArgs(['--crowd', 'plain', '--restore', ...flag]), load);
      expect(r.skipped).toEqual(['plain']);
      expect(r.options.crowds).toEqual([]);
      expect(r.skipLogin).toBe(true);
    }
  });
  it('the prep-only scenario is kept (its @attackable off must be undone) and the login happens', () => {
    const r = dropUnrestorable(parseRestoreArgs(['--crowd', 'prepped', '--restore']), load);
    expect(r.skipped).toEqual([]);
    expect(r.options.crowds).toEqual(['prepped']);
    expect(r.skipLogin).toBe(false);
  });
  it('a waiting GOD-OWED marker keeps the login even when every scenario was dropped', () => {
    expect(dropUnrestorable(parseRestoreArgs(['--crowd', 'plain', '--restore']), load, true).skipLogin).toBe(false);
  });
  it('restoreSession does not enter or clean a prep-only scenario', async () => {
    // The page answers the loopback read (restore is off, so nothing else is asked of it).
    const page = {
      evaluate: async (js: string) => (js.includes('__aceConnection') ? { bridge: 'ws://127.0.0.1:9090', href: 'http://127.0.0.1:3000/' } : null),
      waitForTimeout: async () => undefined,
    };
    let entered = 0, cleaned = 0;
    const logs: string[] = [];
    await restoreSession(page as never, { crowds: ['prepped'], sweep: false, restore: false, home: 'town-noon' }, [prepOnly], null, {
      goto: async () => { entered++; return { arrived: true }; }, cleanup: async () => { cleaned++; return { remaining: 0 }; }, sweep: async () => ({ remaining: 0 }),
      log: (m) => logs.push(m), err: () => undefined,
    });
    expect(entered).toBe(0);
    expect(cleaned).toBe(0);
    expect(logs.join('\n')).toMatch(/prepped: no population\.spawn \(a prep-only scenario\), nothing to remove/);
  });
});

// -- perf-with-restore -----------------------------------------------------------------------------------------------------------------------------

describe('perf-with-restore', () => {
  const opts = (over: Partial<ReturnType<typeof parseWithRestoreArgs>> = {}): ReturnType<typeof parseWithRestoreArgs> => ({ crowds: ['a', 'b'], home: null, tries: 3, gapS: 20, command: ['tool', '--x'], ...over });
  function deps(cmdCode: number, restoreCodes: number[]): { d: WithRestoreDeps; order: string[]; sleeps: number[]; logs: string[] } {
    const order: string[] = [], sleeps: number[] = [], logs: string[] = [];
    let i = 0;
    const d: WithRestoreDeps = {
      runCommand: async (c) => { order.push(`cmd ${c.join(' ')}`); return cmdCode; },
      runRestore: async (a) => { order.push(`restore ${a.join(' ')}`); return restoreCodes[Math.min(i++, restoreCodes.length - 1)]!; },
      sleep: async (ms) => { sleeps.push(ms); }, log: (l) => logs.push(l),
    };
    return { d, order, sleeps, logs };
  }
  it('runs the command, then the restore with every --crowd and --restore, and returns the command\'s exit code', async () => {
    const x = deps(3, [0]);
    expect(await withRestore(opts(), x.d)).toBe(3);
    expect(x.order).toEqual(['cmd tool --x', 'restore --crowd a --crowd b --restore']);
  });
  it('the restore runs even when the command failed with a preflight, gate or kill code, and passes --home through', async () => {
    for (const code of [1, 2, 3, 10, 75, 143]) {
      const x = deps(code, [0]);
      expect(await withRestore(opts({ crowds: ['a'], home: 'town-40fps' }), x.d)).toBe(code);
      expect(x.order[1]).toBe('restore --crowd a --restore --home town-40fps');
    }
  });
  it('a command that ended with usage (64) or not-staff (78) sent nothing to the game: no restore login at all, and its code is returned', async () => {
    for (const code of [64, 78]) {
      const x = deps(code, [0]);
      expect(await withRestore(opts(), x.d)).toBe(code);
      expect(x.order).toEqual(['cmd tool --x']);
      expect(x.logs.join('\n')).toMatch(/nothing to restore/);
    }
  });
  it('a restore that is itself refused as not-staff (78) is not retried and does not turn the command\'s code into 4', async () => {
    const x = deps(3, [78]);
    expect(await withRestore(opts(), x.d)).toBe(3);
    expect(x.order.filter((o) => o.startsWith('restore'))).toHaveLength(1);
    expect(x.sleeps).toEqual([]);
  });
  it('a restore that fails is retried after the gap, and a late success keeps the command\'s code', async () => {
    const x = deps(0, [3, 10, 0]);
    expect(await withRestore(opts({ gapS: 7 }), x.d)).toBe(0);
    expect(x.order.filter((o) => o.startsWith('restore'))).toHaveLength(3);
    expect(x.sleeps).toEqual([7000, 7000]);
  });
  it('a restore that never reaches 0 wins with exit 4 and a RESTORE-FAILED line naming the command\'s code, even over a command code of 0', async () => {
    for (const cmd of [0, 3]) {
      const x = deps(cmd, [3]);
      expect(await withRestore(opts({ tries: 2 }), x.d)).toBe(EXIT_RESTORE_FAILED);
      expect(x.order.filter((o) => o.startsWith('restore'))).toHaveLength(2);
      expect(x.sleeps).toHaveLength(1);
      expect(x.logs.join('\n')).toMatch(new RegExp(`RESTORE-FAILED: .*last 3.*the command's code was ${cmd}`));
    }
  });
  it('parse: everything before -- is ours, everything after is the command verbatim (including flags that look like ours)', () => {
    const o = parseWithRestoreArgs(['--crowd', 'a', '--tries', '2', '--gap-s', '5', '--', 'npx', 'tsx', 'tools/perf-ablate.ts', '--crowd', 'zzz', '--tries', '9']);
    expect(o).toEqual({ crowds: ['a'], home: null, tries: 2, gapS: 5, command: ['npx', 'tsx', 'tools/perf-ablate.ts', '--crowd', 'zzz', '--tries', '9'] });
    expect(restoreArgs({ crowds: [], home: null })).toEqual(['--restore']);
  });
  it.each([
    [['--crowd', 'a'], /after `--`/],
    [['--crowd', 'a', '--'], /after `--`/],
    [['--bogus', '--', 'x'], /unknown argument/],
    [['--crowd', '--', 'x'], /needs a value/],
    [['--crowd', 'a', '--crowd', 'a', '--', 'x'], /twice/],
    [['--tries', '0', '--', 'x'], /1 to 10/],
    [['--tries', 'two', '--', 'x'], /whole number/],
  ])('parse refuses %j', (argv, why) => { expect(() => parseWithRestoreArgs(argv as string[])).toThrow(why); });
});

// -- the scene flag a queue job needs ----------------------------------------------------------------------------------------------------------------

describe('scene flags for a scheduler job', () => {
  // Expected values written from the scenario files' own teleport cells and realms (first four hex digits of the cell, the realm field or 0), not from the function.
  it.each([
    ['holtburg-town-view', '--scene 0:0xA8B5'],
    ['tent-a1a4', '--scene 0:0xA1A4'],
    ['drift-hub-wall', '--scene 1:0x0007'],
    ['ml-fight-replay', '--scene 1:0x15B3'],
    ['ml-density-100-combat-r113', '--scene 113:0x15B3'],
  ])('%s -> %s', (name, flag) => { expect(sceneFlagFor(loadScenario(name))).toBe(flag); });
  it('cmdScene joins the distinct flags in first-seen order and refuses an unknown scenario', () => {
    expect(cmdScene(['holtburg-town-view', 'drift-hub-wall', 'holtburg-town-view'])).toBe('--scene 0:0xA8B5 --scene 1:0x0007');
    expect(() => cmdScene(['no-such-scenario'])).toThrow();
  });
});

// -- the stall diagnostic -----------------------------------------------------------------------------------------------------------------------------

describe('login stall diagnostic', () => {
  it('names the page state and the last console lines, and never leaks a password', () => {
    const d = loginStallDiagnostic({ screen: 'character-select', connecting: true, charsel: null }, ['bridge: connect failed url=ws://h/?password=hunter2&x=1', 'noise']);
    expect(d).toContain('"screen":"character-select"');
    expect(d).toContain('"connecting":true');
    expect(d).toContain('connect failed');
    expect(d).not.toContain('hunter2');
    expect(d).toContain('password=***');
  });
  it('keeps only the last 8 lines, and says so plainly when there is nothing', () => {
    const lines = Array.from({ length: 12 }, (_, i) => `line-${i}`);
    const d = loginStallDiagnostic(null, lines);
    expect(d).toContain('no page snapshot');
    expect(d).toContain('line-11');
    expect(d).toContain('line-4');
    expect(d).not.toContain('line-3 ');
    expect(d).not.toContain('line-3|');
    expect(loginStallDiagnostic({}, [])).toContain('no console lines of note');
  });
});

// -- a login the server refused ---------------------------------------------------------------------------------------------------------------------

describe('login refused before the world', () => {
  // The two console lines a wrong password produced on a queue run (client AccountBoot dialog; the client's own diagnostic outcome).
  const boot = "[AC] AccountBoot: You have been booted from Asheron's Call because the password entered for this account was not correct.";
  const diag = '[dw-diag] client-preworld {"outcome":"login_refused","era":"eor"}';
  it.each([[boot, true], [diag, true], ['[AC] ACE: Handshake complete', false], ['[AC] ACE: Disconnected (everOpened=true, deliberate=true)', false], ['[AC] character list loaded', false]])('%s -> %s', (line, hit) => {
    expect(LOGIN_REFUSED_RE.test(line)).toBe(hit);
  });
  it('inside a queue job: the account-setup text with the login-refused marker, job and machine named, and exit-78 routing (queue: true)', () => {
    const q = queueContext(grantEnv(tmp()))!;
    const r = loginRefusal(boot, 'acct-q', q);
    expect(r.queue).toBe(true);
    expect(r.text.split('\n')[0]).toBe('queue-account-refused: reason=login-refused account=acct-q machine=box-x job=job-q1');
    expect(r.text).toMatch(/password entered for this account was not correct/);
    expect(r.text).toMatch(/Exit 78/);
  });
  it('inside a queue job with no AC_PASSWORD: says the tool fell back to the account name', () => {
    const r = loginRefusal(boot, 'acct-q', queueContext(grantEnv(tmp()))!, false);
    expect(r.text).toMatch(/NO AC_PASSWORD/);
    expect(loginRefusal(boot, 'acct-q', queueContext(grantEnv(tmp()))!, true).text).not.toMatch(/NO AC_PASSWORD/);
  });
  it('outside a queue job: a plain error (queue: false), password never printed', () => {
    const r = loginRefusal('connect url=ws://h/?password=hunter2 ' + boot, 'acct-q', null);
    expect(r.queue).toBe(false);
    expect(r.text).toMatch(/^login refused by the game server for 'acct-q'/);
    expect(r.text).not.toContain('hunter2');
  });
});
