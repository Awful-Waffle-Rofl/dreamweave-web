/**
 * test-play - TEST-ONLY quick login: one command, straight into the world with a known character.
 *
 *   npm run test-play            start the dev server if it is not up, print the URL (password hidden), open the browser
 *   npm run test-play -- --print don't open the browser (the URL is still printed with the password hidden)
 *   npm run test-play -- --pool [--account simb04] [--character <name>]
 *                                take the login from the shared test-account pool (a `sim lease`); the command then stays in the
 *                                foreground holding the lease until Ctrl-C. This is the DEFAULT when there is no .test-login.json and
 *                                `sim` is on PATH. A .test-login.json wins unless --pool (or --account) is given.
 *
 * One-time setup: README.md, "Test quick login". Settings: `.test-login.json` (gitignored; template `.test-login.example.json`)
 * or TEST_PLAY_ACCOUNT / _PASSWORD / _CHARACTER / _BRIDGE / _DAT_DIR / _PORT. The pure parts are in tools/lib/test-play.ts.
 *
 * Why this cannot reach players: the page reads the account, credential and character URL parameters only where URL overrides are on
 * (the Vite dev server or a VITE_ACJS_URL_OVERRIDES=1 build; config/urlOverrides.ts). This tool starts the dev server only,
 * and the deployed image never has overrides on.
 *
 * It starts the DreamWeave edition of the Vite dev server (VITE_ACJS_EDITION=dreamweave: the DreamWeave title and branding). The URL-login page reads the
 * dats out of dat/ over HTTP and has no game-folder step (boot/fastTestBoot.ts useLocalGameFiles).
 * It uses no Playwright and no browser profile, so it does not touch the agents' live stack (ACE on 3241, the persistent
 * profile of AC_BROWSER_PROFILE_DIR). The browser is your own default one. The password reaches the browser as an argument
 * of the opener process and lands in that browser's history; it is never printed or written by this tool.
 *
 * Exit codes: 0 ok; 64 settings problem; 69 the dev server did not come up, or no pool lease (manager down, none ready); 66 cannot read this tree's urlLogin.ts (the identity check); 73 dat/ problem.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PORT, IDENTITY_FILE, SETTINGS_FILE, chooseMode, leaseArgs, leaseReadyJob, listenerPid, maskedUrl, onPath, parseCliArgs, parseExportLine, probeServer, settingsFromLease, treeVerdict, openCommand, planDat, playUrl, redactPassword, resolveSettings, viteArgs, viteEnv, viteLogPath, type DatProbe, type TestPlaySettings } from './lib/test-play.ts';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const HOST = '127.0.0.1';

function fail(code: number, msg: string): never {
  console.error(msg);
  process.exit(code);
}

function readSettingsFile(): unknown {
  const p = join(REPO, SETTINGS_FILE);
  if (!existsSync(p)) return null;
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return fail(64, `test-play: ${SETTINGS_FILE} is not valid JSON`); }
}

function probeDat(datDir: string | null): DatProbe {
  const dat = join(REPO, 'dat');
  let datIsSymlink = false;
  let datIsDirectory = false;
  try { const l = lstatSync(dat); datIsSymlink = l.isSymbolicLink(); datIsDirectory = l.isDirectory(); } catch { /* absent */ }
  return {
    portalReachable: existsSync(join(dat, 'client_portal.dat')),
    datIsSymlink,
    datIsDirectory,
    datDirHasPortal: !!datDir && existsSync(join(datDir, 'client_portal.dat')),
  };
}

/** Anything answering on the port (polling our own spawn). */
async function anyAnswer(port: number): Promise<boolean> {
  try { return (await fetch(`http://${HOST}:${port}/`, { signal: AbortSignal.timeout(2000) })).ok; } catch { return false; }
}

/** The working directory of the process listening on `port` (Linux/WSL), resolved; null when it cannot be read. */
function listenerCwd(port: number): string | null {
  if (process.platform !== 'linux') return null;
  const r = spawnSync('ss', ['-ltnpH', `sport = :${port}`], { encoding: 'utf8' });
  const pid = r.status === 0 ? listenerPid(r.stdout) : null;
  if (pid === null) return null;
  try { return realpathSync(`/proc/${pid}/cwd`); } catch { return null; }
}

const probe = async (port: number) => {
  let source: string;
  try { source = readFileSync(join(REPO, IDENTITY_FILE), 'utf8'); } catch { return fail(66, `test-play: cannot read ${IDENTITY_FILE} in this tree`); }
  const content = await probeServer(port, (u) => fetch(u, { signal: AbortSignal.timeout(5000) }), source);
  return treeVerdict(content, content === 'ours' ? listenerCwd(port) : null, realpathSync(REPO));
};

interface Lease { child: ChildProcess; job: string; alive: boolean }

/** Ask the sim manager for a pool account: spawn `sim lease`, read its `export` lines up to the `ready` line. The lease lasts while the child runs. */
function takeLease(account: string | null, timeoutMs: number): Promise<{ lease: Lease; vars: Record<string, string> }> {
  return new Promise((resolveLease, reject) => {
    let child: ChildProcess;
    try { child = spawn('sim', leaseArgs(account), { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { return reject(new Error(`test-play: could not run sim (${(e as Error).message})`)); }
    const vars: Record<string, string> = {};
    let buf = '';
    let errTail = '';
    let settled = false;
    const done = (fn: () => void): void => { if (!settled) { settled = true; clearTimeout(timer); fn(); } };
    const timer = setTimeout(() => done(() => { child.kill('SIGTERM'); reject(new Error(`test-play: no ready lease within ${Math.round(timeoutMs / 60000)} min (every pool account busy? see: sim status)`)); }), timeoutMs);
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        const kv = parseExportLine(line);
        if (kv) { vars[kv[0]] = kv[1]; continue; }
        const job = leaseReadyJob(line);
        if (job) { const lease: Lease = { child, job: vars.SIM_JOB ?? job, alive: true }; return done(() => resolveLease({ lease, vars })); }
        if (line.trim()) console.log(`[test-play] sim: ${line.trim()}`);
      }
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (chunk: string) => { errTail = (errTail + chunk).slice(-400); });
    child.once('error', (err) => done(() => reject(new Error(`test-play: could not run sim (${err.message}); is it on PATH?`))));
    child.once('exit', (code) => done(() => reject(new Error(code === 69
      ? 'test-play: the sim manager is down (sim exit 69); start it, or use .test-login.json'
      : `test-play: sim lease ended before a lease was ready (exit ${code})${errTail.trim() ? `: ${errTail.trim().replace(/\s+/g, ' ')}` : ''}`))));
  });
}

/** Hold the lease in the foreground until Ctrl-C; the account is released when the lease process ends. */
function holdLease(lease: Lease, account: string): Promise<void> {
  console.log(`[test-play] holding pool account ${account} (sim job ${lease.job}); Ctrl-C to release the account`);
  return new Promise((done) => {
    const release_ = (why: string): void => {
      if (lease.alive) { lease.alive = false; lease.child.kill('SIGTERM'); console.log(`[test-play] ${why}: released ${account}`); }
      done();
    };
    lease.child.once('exit', () => {
      if (lease.alive) { lease.alive = false; console.error(`[test-play] WARNING: the sim lease ended; ${account} is no longer held and a sim job may take it`); }
      done();
    });
    process.once('SIGINT', () => release_('Ctrl-C'));
    process.once('SIGTERM', () => release_('terminated'));
  });
}

async function main(): Promise<void> {
  let cli: ReturnType<typeof parseCliArgs>;
  try { cli = parseCliArgs(process.argv.slice(2)); } catch (e) { return fail(64, (e as Error).message); }
  const printOnly = cli.print;
  // Explicit settings: the file, or an account in the environment.
  const fileExists = existsSync(join(REPO, SETTINGS_FILE)) || !!process.env.TEST_PLAY_ACCOUNT?.trim();
  const mode = chooseMode({ pool: cli.pool, settingsFileExists: fileExists, simOnPath: onPath('sim', process.env.PATH, existsSync) });
  let s: TestPlaySettings;
  let lease: Lease | null = null;
  if (mode === 'pool') {
    const port = process.env.TEST_PLAY_PORT ? Number(process.env.TEST_PLAY_PORT) : DEFAULT_PORT;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return fail(64, 'test-play: TEST_PLAY_PORT must be an integer 1-65535');
    console.log(`[test-play] asking the sim manager for a pool account${cli.account ? ` (${cli.account})` : ''}...`);
    try {
      const got = await takeLease(cli.account, 10 * 60_000);
      lease = got.lease;
      const held = got.lease;
      // Any exit path (a failed step, an exception) ends the lease child, which releases the account.
      process.once('exit', () => { if (held.alive) held.child.kill('SIGTERM'); });
      s = settingsFromLease(got.vars, cli.character ?? process.env.TEST_PLAY_CHARACTER?.trim() ?? null, port);
    } catch (e) { lease?.child.kill('SIGTERM'); return fail(69, (e as Error).message); }
  } else {
    try { s = resolveSettings(readSettingsFile(), process.env); } catch (e) { return fail(64, (e as Error).message); }
    if (cli.character) s = { ...s, character: cli.character };
  }
  try { await run(s, printOnly); } catch (e) { lease?.child.kill('SIGTERM'); throw e; }
  if (lease) await holdLease(lease, s.account);
}

async function run(s: TestPlaySettings, printOnly: boolean): Promise<void> {

  // dat/: link the owner's folder when the repo has none. `-n` semantics: an existing link is replaced, never followed
  // (CLAUDE.md, "Tests": a followed link creates a self-loop inside the shared dat folder and Vite's watcher dies on ELOOP).
  const plan = planDat(s.datDir, probeDat(s.datDir));
  if (plan.kind === 'fail') return fail(73, `test-play: ${plan.why}`);
  if (plan.kind === 'link') {
    if (plan.replaceExistingLink) rmSync(join(REPO, 'dat'), { force: true });
    symlinkSync(plan.target, join(REPO, 'dat'), 'dir');
    console.log(`[test-play] dat/ -> ${plan.target}`);
  }

  const found = await probe(s.port);
  if (found === 'ours') {
    console.log(`[test-play] this tree's dev server is already up on ${HOST}:${s.port}; reusing it`);
  } else if (found === 'other') {
    return fail(69, `test-play: port ${s.port} is serving something else (another worktree's dev server?); set "port" in ${SETTINGS_FILE} or TEST_PLAY_PORT`);
  } else {
    const log = viteLogPath(tmpdir(), s.port);
    const fd = openSync(log, 'a');
    const child = spawn(join(REPO, 'node_modules', '.bin', 'vite'), viteArgs(s.port), { cwd: REPO, env: viteEnv(process.env), detached: true, stdio: ['ignore', fd, fd] });
    let exited = false;
    let spawnError: string | null = null;
    child.once('exit', () => { exited = true; });
    child.once('error', (err) => { exited = true; spawnError = err.message; });
    child.unref();
    if (child.pid !== undefined) console.log(`[test-play] starting the dev server on ${HOST}:${s.port} (pid ${child.pid}, log ${log}); it keeps running after this command ends. Stop it with: kill ${child.pid}`);
    const until = Date.now() + 120_000;
    while (Date.now() < until && !exited && !(await anyAnswer(s.port))) await new Promise((r) => setTimeout(r, 500));
    if (exited || !(await anyAnswer(s.port))) {
      const why = spawnError !== null ? `could not start: ${spawnError} ("npm install" never ran?)` : exited ? 'exited at once (port taken, or "npm install" never ran?)' : 'did not answer within 120 s';
      return fail(69, redactPassword(`test-play: the dev server ${why}; see ${log}`, s));
    }
  }
  // Whatever answered, it must be this tree before the URL (with the password) is printed or opened.
  if ((await probe(s.port)) !== 'ours') return fail(69, `test-play: port ${s.port} is not serving this tree's dev server; set "port" in ${SETTINGS_FILE} or TEST_PLAY_PORT`);

  console.log(`[test-play] ${maskedUrl(s, HOST)}`);
  if (printOnly) { console.log('[test-play] --print: not opening the browser'); return; }
  const isWsl = process.platform === 'linux' && /microsoft/i.test(release());
  const open = openCommand(playUrl(s, HOST), process.platform, isWsl);
  // rundll32's exit code says nothing about the browser; elsewhere a non-zero exit means no handler opened it.
  const r = spawnSync(open.cmd, open.args, { stdio: 'ignore' });
  const failed = r.error ? r.error.message : open.cmd !== 'rundll32.exe' && r.status !== 0 ? `exit ${r.status}` : null;
  const how = s.password ? ', with your real password in place of ***' : '';
  if (failed) console.error(redactPassword(`[test-play] could not open the browser with ${open.cmd} (${failed}); open the URL above yourself${how}`, s));
  else console.log('[test-play] opened in your default browser');
}

await main();
