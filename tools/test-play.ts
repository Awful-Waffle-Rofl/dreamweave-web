/**
 * test-play - TEST-ONLY quick login: one command, straight into the world with a known character.
 *
 *   npm run test-play            start the dev server if it is not up, print the URL (password hidden), open the browser
 *   npm run test-play -- --print don't open the browser (the URL is still printed with the password hidden)
 *
 * One-time setup: README.md, "Test quick login". Settings: `.test-login.json` (gitignored; template `.test-login.example.json`)
 * or TEST_PLAY_ACCOUNT / _PASSWORD / _CHARACTER / _BRIDGE / _DAT_DIR / _PORT. The pure parts are in tools/lib/test-play.ts.
 *
 * Why this cannot reach players: the page reads the account, credential and character URL parameters only where URL overrides are on
 * (the Vite dev server or a VITE_ACJS_URL_OVERRIDES=1 build; config/urlOverrides.ts). This tool starts the dev server only,
 * and the deployed image never has overrides on.
 *
 * It starts the plain Vite dev server (no VITE_ACJS_EDITION), which serves the dats out of dat/ and has no game-folder step.
 * It uses no Playwright and no browser profile, so it does not touch the agents' live stack (ACE on 3241, the persistent
 * profile of AC_BROWSER_PROFILE_DIR). The browser is your own default one. The password reaches the browser as an argument
 * of the opener process and lands in that browser's history; it is never printed or written by this tool.
 *
 * Exit codes: 0 ok; 64 settings problem; 69 the dev server did not come up; 73 dat/ problem.
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, openSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { release, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SETTINGS_FILE, maskedUrl, probeServer, openCommand, planDat, playUrl, redactPassword, resolveSettings, viteArgs, viteEnv, viteLogPath, type DatProbe, type TestPlaySettings } from './lib/test-play.ts';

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

const probe = (port: number) => probeServer(port, (u) => fetch(u, { signal: AbortSignal.timeout(5000) }));

async function main(): Promise<void> {
  const printOnly = process.argv.includes('--print');
  let s: TestPlaySettings;
  try { s = resolveSettings(readSettingsFile(), process.env); } catch (e) { return fail(64, (e as Error).message); }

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
  // explorer.exe reports exit 1 on success; only a spawn failure matters.
  const r = spawnSync(open.cmd, open.args, { stdio: 'ignore' });
  if (r.error) console.error(redactPassword(`[test-play] could not run ${open.cmd} (${r.error.message}); open the URL above yourself, with your real password in place of ***`, s));
  else console.log('[test-play] opened in your default browser');
}

await main();
