/**
 * Self-test for tools/lib/account-lock.ts (pure functions, file IO against a throwaway directory, and two
 * child processes; no browser, no server).
 * Usage: NODE_OPTIONS=--max-old-space-size=3072 npx tsx tools/account-lock.selftest.ts   (exit 1 on a failed check)
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ACCOUNT_LOCKED_EXIT, AccountLockedError, HEARTBEAT_STALE_MS, MAX_AGE_MS, PERF_ACCOUNT, PERF_CHARACTER, UNREADABLE_GRACE_MS,
  __resetForTests, accountOf, breakStaleLock, claimAccount, decideClaim, defaultAccount, formatHolder, heartbeat, lockDirFor, lockFileName,
  parseHolder, parseWaitSec, perfSetupProblem, readLock, refusalLine, releaseLock, serverTargetOf, sharedDefaultAccount, sideOf, staleReason,
  targetOfHost, tryClaimOnce, type Holder, type Self,
} from './lib/account-lock.ts';
import { gameUrl } from './lib/game-session.ts';
import { ACCOUNT as RETAIL_AB_ACCOUNT } from './retail-ab-scenes.ts';
import { STREAMING_AB_ACCOUNT } from './gpu-queue-lib.mjs';

let fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) { fail++; console.error(`FAIL ${name}: got ${JSON.stringify(got)} want ${JSON.stringify(want)}`); } else console.log(`ok   ${name}`);
};

// --- default accounts ---
const PLATFORMS: NodeJS.Platform[] = ['linux', 'darwin', 'win32'];
for (const platform of PLATFORMS) {
  eq(`perf default differs from the shared default (${platform})`, defaultAccount({ role: 'perf', env: {}, platform }) !== defaultAccount({ role: 'shared', env: {}, platform }), true);
  eq(`perf default is PERF_ACCOUNT (${platform})`, defaultAccount({ role: 'perf', env: {}, platform }), PERF_ACCOUNT);
  eq(`AC_ACCOUNT wins for the perf role (${platform})`, defaultAccount({ role: 'perf', env: { AC_ACCOUNT: 'other1' }, platform }), 'other1');
  eq(`AC_ACCOUNT wins for the shared role (${platform})`, defaultAccount({ role: 'shared', env: { AC_ACCOUNT: 'other1' }, platform }), 'other1');
}
eq('shared default unchanged: testacjs off macOS', defaultAccount({ env: {}, platform: 'linux' }), 'testacjs');
eq('shared default unchanged: testacjs2 on macOS', defaultAccount({ env: {}, platform: 'darwin' }), 'testacjs2');
eq('shared default helper agrees', [sharedDefaultAccount('win32'), sharedDefaultAccount('darwin')], ['testacjs', 'testacjs2']);
const otherDefaults = ['testacjs', 'testacjs2', 'testacjs3', RETAIL_AB_ACCOUNT, STREAMING_AB_ACCOUNT];
eq('PERF_ACCOUNT is none of the other tools\' accounts (harness, macOS, retail-ab, streaming-ab, gpu-queue)', otherDefaults.includes(PERF_ACCOUNT), false);
eq('PERF_ACCOUNT survives ACE lowercasing', PERF_ACCOUNT, PERF_ACCOUNT.toLowerCase());
eq('PERF_CHARACTER is not the testacjs perf character', (PERF_CHARACTER as string) !== 'Perf Tester', true);
eq('gameUrl perf role -> account=PERF_ACCOUNT', accountOf(gameUrl({ role: 'perf', env: {}, platform: 'linux' })), PERF_ACCOUNT);
eq('gameUrl default role -> testacjs (unchanged)', accountOf(gameUrl({ env: {}, platform: 'linux' })), 'testacjs');
eq('gameUrl perf role, AC_ACCOUNT set -> that account', accountOf(gameUrl({ role: 'perf', env: { AC_ACCOUNT: 'Mine7' }, platform: 'linux' })), 'mine7');
eq('gameUrl perf role, AC_URL wins as-is', accountOf(gameUrl({ role: 'perf', env: { AC_URL: 'http://localhost:3000/?ace&bridge=ws://localhost:9090&account=testacjs3&password=x' } })), 'testacjs3');

// --- setup check ---
eq('setup: a staff character needs nothing', perfSetupProblem(PERF_ACCOUNT, true), null);
eq('setup: unknown (older build) is not treated as missing', perfSetupProblem(PERF_ACCOUNT, null), null);
const setup = perfSetupProblem(PERF_ACCOUNT, false) ?? '';
eq('setup: a plain player names the exact console command', [setup.includes(`set-accountaccess ${PERF_ACCOUNT} 4`), setup.includes(`accountcreate ${PERF_ACCOUNT} ${PERF_ACCOUNT} 4`), setup.split('\n').length], [true, true, 1]);

// --- lock keys ---
eq('target: localhost bridge is local', serverTargetOf('http://localhost:3000/?ace&bridge=ws://localhost:9090&account=a'), 'local');
eq('target: two local bridges share one key', serverTargetOf('http://localhost:3241/?ace&bridge=ws://127.0.0.1:9097&account=a'), 'local');
eq('target: v6 loopback page, no bridge', serverTargetOf('http://[::1]:3000/?ace&account=a'), 'local');
eq('target: remote bridge host, port ignored', serverTargetOf('http://localhost:3000/?ace&bridge=wss://Bridge.Example.com:443/connect&account=a'), 'bridge.example.com');
eq('target: no bridge -> page host', serverTargetOf('https://play.example.com/?account=a'), 'play.example.com');
eq('target: garbage', serverTargetOf('not a url'), 'unknown');
eq('target of a launcher bridge', [targetOfHost('ws://localhost:9090'), targetOfHost('wss://b.example/x')], ['local', 'b.example']);
eq('account: lowercased', accountOf('http://x/?account=TestACJS&password=p'), 'testacjs');
eq('account: none', accountOf('http://x/?ace'), null);
eq('lock file name: sanitized', lockFileName('bridge.example.com', 'A/b c'), 'bridge.example.com--a_b_c.lock');
eq('lock file name: target and account both in it', lockFileName('local', 'testacjs') !== lockFileName('local', PERF_ACCOUNT) && lockFileName('local', 'x') !== lockFileName('remote', 'x'), true);

// --- sides and directories ---
eq('side: WSL by env', sideOf('linux', { WSL_DISTRO_NAME: 'Ubuntu' }, null), 'wsl');
eq('side: WSL by /proc/version', sideOf('linux', {}, 'Linux version 6.6.87.2-microsoft-standard-WSL2'), 'wsl');
eq('side: plain linux', sideOf('linux', {}, 'Linux version 6.1.0-debian'), 'linux');
eq('side: windows / mac', [sideOf('win32', {}, null), sideOf('darwin', {}, null)], ['win32', 'darwin']);
const win = lockDirFor('win32', { ProgramData: 'C:\\ProgramData' }, 'C:\\Temp');
const wsl = lockDirFor('wsl', {}, '/tmp');
eq('dir: WSL and Windows name the same directory', wsl.dir, '/mnt/c/' + win.dir.slice(3).replace(/\\/g, '/'));
eq('dir: shared flag', [win.sharedAcrossWslAndWindows, wsl.sharedAcrossWslAndWindows, lockDirFor('darwin', {}, '/tmp').sharedAcrossWslAndWindows], [true, true, false]);
eq('dir: mac / linux use the temp dir', lockDirFor('linux', {}, '/tmp').dir, '/tmp/dreamweave-web-account-locks');

// --- holders and staleness ---
const NOW = Date.parse('2026-12-01T16:00:00Z');
const self: Self = { pid: 1000, side: 'wsl', host: 'box' };
const holder = (o: Partial<Holder> = {}): Holder => ({ v: 1, nonce: 'n1', pid: 2000, side: 'wsl', host: 'box', tool: 'tools/hitch-probe.ts', account: 'testacjs', target: 'local', startedAt: new Date(NOW - 60_000).toISOString(), ...o });
const alive = () => true, dead = () => false;
eq('parse: round trip', parseHolder(JSON.stringify(holder())), holder());
eq('parse: empty (being written)', parseHolder(''), null);
eq('parse: wrong version / missing pid / bad date', [parseHolder(JSON.stringify({ ...holder(), v: 2 })), parseHolder(JSON.stringify({ ...holder(), pid: 'x' })), parseHolder(JSON.stringify({ ...holder(), startedAt: 'never' }))], [null, null, null]);
eq('format: pid, side, tool, start', formatHolder(holder({ startedAt: '2026-12-01T15:43:03.123Z' })), 'pid 2000 (wsl on box) tools/hitch-probe.ts since 2026-12-01T15:43:03Z');
eq('stale: fresh live holder is honoured', staleReason(holder(), NOW - 1000, NOW, self, alive), null);
eq('stale: heartbeat too old', /no heartbeat/.test(staleReason(holder(), NOW - HEARTBEAT_STALE_MS - 1000, NOW, self, alive) ?? ''), true);
eq('stale: heartbeat just inside the bound is honoured', staleReason(holder(), NOW - HEARTBEAT_STALE_MS + 1000, NOW, self, alive), null);
eq('stale: older than the max age', /started .* h ago/.test(staleReason(holder({ startedAt: new Date(NOW - MAX_AGE_MS - 1000).toISOString() }), NOW, NOW, self, alive) ?? ''), true);
eq('stale: same side, pid gone', staleReason(holder(), NOW, NOW, self, dead), 'holder pid 2000 is gone');
eq('stale: other side, pid not checkable -> heartbeat only', staleReason(holder({ side: 'win32' }), NOW, NOW, self, dead), null);
eq('stale: other host -> heartbeat only', staleReason(holder({ host: 'other' }), NOW, NOW, self, dead), null);
eq('stale: unreadable but young (being written) is honoured', staleReason(null, NOW - 1000, NOW, self, alive), null);
eq('stale: unreadable and old', /unreadable/.test(staleReason(null, NOW - UNREADABLE_GRACE_MS - 1000, NOW, self, alive) ?? ''), true);
eq('decide: none -> free', decideClaim(null, self, NOW, alive), { kind: 'free' });
eq('decide: live -> held', decideClaim({ holder: holder(), mtimeMs: NOW }, self, NOW, alive).kind, 'held');
eq('decide: dead -> stale', decideClaim({ holder: holder(), mtimeMs: NOW }, self, NOW, dead).kind, 'stale');
const line = refusalLine('testacjs', 'local', holder(), '/locks/local--testacjs.lock');
eq('refusal: one line naming pid, tool, start time and how to proceed', [line.split('\n').length, line.includes('pid 2000'), line.includes('tools/hitch-probe.ts'), line.includes('since 2026-12-01T15:59:00Z'), line.includes('AC_ACCOUNT_WAIT')], [1, true, true, true, true]);
eq('refusal: unknown holder still one line', refusalLine('a', 'local', null, '/p').split('\n').length, 1);
eq('wait: unset / number / capped / bad', [parseWaitSec(undefined).sec, parseWaitSec('30').sec, parseWaitSec('99999').sec, !!parseWaitSec('soon').error, !!parseWaitSec('-1').error], [0, 30, 600, true, true]);

// --- file IO in a throwaway directory ---
const dir = mkdtempSync(join(tmpdir(), 'account-lock-selftest-'));
try {
  const path = join(dir, lockFileName('local', 'testacjs'));
  const meA: Self = { pid: 4001, side: 'wsl', host: 'box' };
  const meB: Self = { pid: 4002, side: 'wsl', host: 'box' };
  const hA = holder({ pid: 4001, nonce: 'A', startedAt: new Date().toISOString() });
  const hB = holder({ pid: 4002, nonce: 'B', tool: 'tools/retail-ab.ts', startedAt: new Date().toISOString() });
  eq('io: first claim succeeds', tryClaimOnce(path, hA, meA, Date.now, alive).ok, true);
  const second = tryClaimOnce(path, hB, meB, Date.now, alive);
  eq('io: a second claimant is refused while the first is alive (lock honoured)', [second.ok, second.ok ? null : second.holder?.pid], [false, 4001]);
  eq('io: the refused claim left the holder\'s file intact', readLock(path)?.holder?.nonce, 'A');
  eq('io: release by a non-holder leaves the file', (releaseLock(path, 'B'), readLock(path)?.holder?.nonce), 'A');
  eq('io: heartbeat by the holder', heartbeat(path, 'A', Date.now()), true);
  eq('io: heartbeat by a non-holder is refused', heartbeat(path, 'B', Date.now()), false);
  const third = tryClaimOnce(path, hB, meB, Date.now, dead);
  eq('io: a dead same-side holder is broken and the claim succeeds', [third.ok, third.broke.length, /holder pid 4001 is gone/.test(third.broke[0] ?? '')], [true, 1, true]);
  eq('io: the new holder owns the file', readLock(path)?.holder?.nonce, 'B');
  // An other-side holder (pid not checkable) whose heartbeat stopped.
  releaseLock(path, 'B');
  const hW = holder({ pid: 9, side: 'win32', nonce: 'W', startedAt: new Date().toISOString() });
  tryClaimOnce(path, hW, { pid: 9, side: 'win32', host: 'box' }, Date.now, alive);
  eq('io: other-side holder with a live heartbeat is honoured', tryClaimOnce(path, hA, meA, Date.now, dead).ok, false);
  const old = new Date(Date.now() - HEARTBEAT_STALE_MS - 5000);
  utimesSync(path, old, old);
  const fourth = tryClaimOnce(path, hA, meA, Date.now, dead);
  eq('io: other-side holder with a stopped heartbeat is broken', [fourth.ok, /no heartbeat/.test(fourth.broke[0] ?? '')], [true, true]);
  // breakStaleLock never removes a fresh lock that replaced the judged one.
  const judged = readFileSync(path, 'utf8');
  writeFileSync(path, JSON.stringify(hB));
  eq('io: breaking a lock that was replaced in between keeps the replacement', [breakStaleLock(path, judged), readLock(path)?.holder?.nonce], [false, 'B']);
  eq('io: breaking the judged lock removes it', [breakStaleLock(path, readFileSync(path, 'utf8')), existsSync(path)], [true, false]);

  // In-process claims: reentrant, released on the last release.
  __resetForTests();
  const c1 = await claimAccount({ account: 'reent', target: 'local', tool: 'selftest', dir, log: () => {} });
  const c2 = await claimAccount({ account: 'reent', target: 'local', tool: 'selftest', dir, log: () => {} });
  c1.release();
  eq('claim: reentrant within a process; the file stays until the last release', existsSync(c1.path), true);
  c2.release();
  eq('claim: the last release removes the file', existsSync(c1.path), false);

  // Two processes: a child holds the account; this process is refused, then breaks the lock once the child is killed.
  const lib = join(process.cwd(), 'tools', 'lib', 'account-lock.ts');
  const child = join(dir, 'holder.mts');
  writeFileSync(child, `import { claimAccount } from ${JSON.stringify(lib)};\n`
    + `await claimAccount({ account: 'xproc', target: 'local', tool: 'tools/holder-child.ts', dir: ${JSON.stringify(dir)} });\n`
    + `console.log('READY'); setInterval(() => {}, 1000);\n`);
  const proc = spawn(process.execPath, ['--import', 'tsx', child], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('child never became ready')), 60_000);
    proc.stdout.on('data', (b: Buffer) => { if (b.toString().includes('READY')) { clearTimeout(t); resolve(); } });
    proc.on('exit', (c) => { clearTimeout(t); reject(new Error(`child exited ${c}`)); });
  });
  let refused: AccountLockedError | null = null;
  try { (await claimAccount({ account: 'xproc', target: 'local', tool: 'selftest', dir, log: () => {} })).release(); } catch (e) { if (e instanceof AccountLockedError) refused = e; else throw e; }
  eq('xproc: a second process is refused, naming the holder pid and tool', [!!refused, refused?.message.includes(`pid ${proc.pid}`), refused?.message.includes('tools/holder-child.ts')], [true, true, true]);
  // The game-session entry point: one line on stderr and exit ACCOUNT_LOCKED_EXIT, never a login.
  const gs = join(process.cwd(), 'tools', 'lib', 'game-session.ts');
  const refuser = join(dir, 'refuser.mts');
  writeFileSync(refuser, `import { claimAccountOrExit } from ${JSON.stringify(gs)};\n`
    + `await claimAccountOrExit({ url: 'http://localhost:3000/?ace&bridge=ws://127.0.0.1:9097&account=XPROC&password=x', dir: ${JSON.stringify(dir)} });\n`
    + `console.log('LOGGED-IN');\n`);
  const r = spawnSync(process.execPath, ['--import', 'tsx', refuser], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, AC_ACCOUNT_WAIT: '' } });
  eq('xproc: claimAccountOrExit on a held account exits 75 with one stderr line, before any login', [r.status, r.status === ACCOUNT_LOCKED_EXIT, r.stderr.trim().split('\n').length, r.stderr.includes(`pid ${proc.pid}`), r.stdout.includes('LOGGED-IN')], [75, true, 1, true, false]);
  proc.kill('SIGKILL');
  await new Promise((res) => proc.once('exit', res));
  const logs: string[] = [];
  const after = await claimAccount({ account: 'xproc', target: 'local', tool: 'selftest', dir, log: (s) => logs.push(s) });
  eq('xproc: after the holder dies (no cleanup), its lock is broken with a message', [logs.some((l) => l.includes(`holder pid ${proc.pid} is gone`))], [true]);
  after.release();
  // A holder that exits normally removes its own lock (exit hook).
  const tidy = join(dir, 'tidy.mts');
  writeFileSync(tidy, `import { claimAccount } from ${JSON.stringify(lib)};\nawait claimAccount({ account: 'tidy', target: 'local', tool: 't', dir: ${JSON.stringify(dir)} });\n`);
  const t = spawnSync(process.execPath, ['--import', 'tsx', tidy], { encoding: 'utf8', timeout: 120_000 });
  eq('xproc: a holder that exits normally leaves no lock behind', [t.status, existsSync(join(dir, lockFileName('local', 'tidy')))], [0, false]);
} finally { rmSync(dir, { recursive: true, force: true }); }
process.exit(fail ? 1 : 0);
