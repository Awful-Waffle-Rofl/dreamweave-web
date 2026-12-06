/**
 * Compile the Enhanced patches' real shaders in a real WebGL2 context.
 *
 *   npx tsx tools/glsl-compile-check.ts [--provider water] [--browser auto|playwright|windows] [--timeout-ms 120000] [--list]
 *
 * Each provider (PROVIDERS below) builds its programs through a real three.js WebGLRenderer on the stub GL context and
 * captures the exact vertex and fragment sources three.js uploads. Those, plus a broken control that must FAIL, are
 * compiled and linked in a headless browser: Playwright's Chromium when it is installed, else Windows Chrome or Edge
 * through WSL interop (auto-detected; `--browser` forces one). The browser runs headless and muted, on SwiftShader.
 *
 * Prints one line per program (with the GL info log of any failure). Exit 0: every program passed and the control failed
 * for its reason. Exit 1: a program failed, the control compiled or failed for another reason, a result was missing, or
 * there was no WebGL2 context. Exit 2: bad arguments, an unknown provider, no program, no browser, or the browser run
 * failed or exceeded its limit (--timeout-ms; a Windows browser is then stopped and its temp folder removed, also on
 * SIGINT and SIGTERM). The run logic is runCheck in tools/lib/glsl-check.ts (selftest: tools/glsl-compile-check.selftest.ts).
 */
import { execFile, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  BROWSER_FLAGS, chooseBrowser, extractDumpedText, RESULT_ELEMENT_ID, runCheck,
  type BrowserChoice, type GlslPageResult, type GlslProgramProvider,
} from './lib/glsl-check.ts';
import { WATER_PROVIDER } from './lib/glsl-check-water.ts';
import { OBJBATCH_PROVIDER } from './lib/glsl-check-objbatch.ts';

/** Every program provider. A new Enhanced patch adds its own here. */
export const PROVIDERS: readonly GlslProgramProvider[] = [WATER_PROVIDER, OBJBATCH_PROVIDER];

export function isWsl(): boolean {
  try { return /microsoft/i.test(readFileSync('/proc/version', 'utf8')); } catch { return false; }
}

export function playwrightExecutable(): string | null {
  try {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as { chromium: { executablePath(): string } };
    return chromium.executablePath();
  } catch { return null; }
}

/** Reject after `ms` with a timeout error; the returned cancel stops the timer. */
function deadline(ms: number): { promise: Promise<never>; cancel: () => void } {
  let timer: NodeJS.Timeout | undefined;
  const promise = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms); });
  return { promise, cancel: () => clearTimeout(timer) };
}

async function runPlaywright(html: string, timeoutMs: number, resultId: string): Promise<string> {
  const require = createRequire(import.meta.url);
  const { chromium } = require('playwright') as typeof import('playwright');
  // Playwright closes its own browser on SIGINT/SIGTERM (its default handlers).
  const browser = await chromium.launch({ headless: true, timeout: timeoutMs, args: BROWSER_FLAGS.filter((f) => !f.startsWith('--headless')) });
  const limit = deadline(timeoutMs);
  try {
    return await Promise.race([limit.promise, (async () => {
      const page = await browser.newPage();
      await page.setContent(html, { timeout: timeoutMs });
      await page.waitForFunction((id) => (document.getElementById(id)?.textContent ?? '') !== '', resultId, { timeout: timeoutMs });
      return (await page.locator(`#${resultId}`).textContent()) ?? '';
    })()]);
  } finally {
    limit.cancel();
    await browser.close();
  }
}

/** One line of output from a Windows tool through interop, or throw naming what is missing. */
function interop(cmd: string, args: string[], what: string): string {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 30000 });
  const out = typeof r.stdout === 'string' ? r.stdout.trim() : '';
  if (r.error || !out) throw new Error(`glsl-check: ${what} failed (${r.error ? r.error.message : 'no output'}); is WSL interop on?`);
  return out;
}

/**
 * Stop every Windows process whose command line contains `marker` (the browser and all of its children carry the
 * unique profile folder in theirs). The WSL side of an interop launch is only a relay: killing it leaves the Windows
 * browser running. Resolves to how many processes were stopped, or -1 when PowerShell could not be run.
 */
export function killWindowsProcessesMatching(marker: string): Promise<number> {
  const m = marker.replace(/'/g, "''");
  const ps = `$m = '${m}'; $n = 0; Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains($m) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue; $n++ }; Write-Output $n`;
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 30000 }, (err, stdout) => {
      const n = Number(typeof stdout === 'string' ? stdout.trim() : '');
      resolve(!err && stdout.trim() !== '' && Number.isFinite(n) ? n : -1);
    });
  });
}

/**
 * Windows Chrome or Edge through WSL interop: the page goes to a fresh folder under the Windows %TEMP% and comes back via
 * --dump-dom. On EVERY exit (result, error, timeout, SIGINT, SIGTERM) the browser processes are stopped by their
 * command line and the folder is removed; a folder that cannot be removed is named on stderr.
 *
 * The cleanup is asynchronous on purpose. `tsx` relays a signal to this process and SIGKILLs it unless the event loop
 * acknowledges within about 30 ms, and `timeout` signals the whole process group, so the browser relay often closes
 * first and the signal lands while cleanup is already running: a synchronous cleanup is killed halfway.
 */
async function runWindows(executable: string, html: string, timeoutMs: number, resultId: string): Promise<string> {
  const winTemp = interop('cmd.exe', ['/c', 'echo %TEMP%'], 'reading the Windows %TEMP%');
  const linuxTemp = interop('wslpath', ['-u', winTemp], 'translating %TEMP%');
  if (!linuxTemp.startsWith('/')) throw new Error(`glsl-check: %TEMP% translated to a non-absolute path '${linuxTemp}'`);
  const dir = mkdtempSync(join(linuxTemp, 'glsl-check-'));
  let winDir = '';
  let cleaning: Promise<void> | null = null;
  const cleanup = (): Promise<void> => (cleaning ??= (async () => {
    if (winDir) {
      for (let i = 0; i < 3; i++) { if (await killWindowsProcessesMatching(winDir) <= 0) break; await sleep(500); }
    }
    for (let i = 0; i < 10 && existsSync(dir); i++) {
      try { await rm(dir, { recursive: true, force: true }); } catch { await sleep(500); }
    }
    if (existsSync(dir)) console.error(`glsl-check: WARNING could not remove ${winDir || dir}; delete it by hand`);
  })());
  const onSignal = (signal: NodeJS.Signals): void => {
    console.error(`glsl-check: ${signal}, stopping the browser and removing ${winDir || dir}`);
    void cleanup().finally(() => process.exit(2));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  let limit: { promise: Promise<never>; cancel: () => void } | null = null;
  try {
    winDir = interop('wslpath', ['-w', dir], 'translating the temp folder');
    const page = join(dir, 'compile.html');
    writeFileSync(page, html);
    const winPage = interop('wslpath', ['-w', page], 'translating the page path').replace(/\\/g, '/');
    // Percent-encode each segment (encodeURI would leave a `#` or `?` in the user's %TEMP% to cut the URL short).
    const url = `file:///${winPage.split('/').map((seg, i) => (i === 0 ? seg : encodeURIComponent(seg))).join('/')}`;
    const child = spawn(executable, [...BROWSER_FLAGS, `--user-data-dir=${winDir}\\profile`, '--virtual-time-budget=30000', '--dump-dom', url], {
      cwd: dir, stdio: ['ignore', 'pipe', 'ignore'],
    });
    // The limit starts with the browser (the interop calls above are synchronous and would eat it before any event).
    limit = deadline(timeoutMs);
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => { out += d; });
    const done = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve(code));
    });
    try {
      await Promise.race([done, limit.promise]);
    } catch (err) {
      child.kill('SIGKILL');
      throw err;
    }
    return extractDumpedText(out, resultId);
  } finally {
    limit?.cancel();
    // Clean up BEFORE dropping the handlers, so a signal arriving now waits for this same cleanup instead of killing it.
    await cleanup();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

/**
 * Load `html` in the chosen headless browser and answer the text the page wrote into `<pre id="resultId">`. The page must be self-contained (an inline
 * script); a page that never writes the element is a timeout (Playwright) or an empty-result error (Windows). tools/three-texonly-equivalence.ts reuses this.
 */
export function runResultPage(choice: Exclude<BrowserChoice, { kind: 'none' }>, html: string, timeoutMs: number, resultId: string): Promise<string> {
  return choice.kind === 'playwright' ? runPlaywright(html, timeoutMs, resultId) : runWindows(choice.executable, html, timeoutMs, resultId);
}

async function runPage(choice: Exclude<BrowserChoice, { kind: 'none' }>, html: string, timeoutMs: number): Promise<GlslPageResult> {
  return JSON.parse(await runResultPage(choice, html, timeoutMs, RESULT_ELEMENT_ID)) as GlslPageResult;
}

// Run only as a script, so the module stays safe to import.
if (process.argv[1] && /glsl-compile-check\.ts$/.test(process.argv[1])) {
  runCheck(process.argv.slice(2), {
    providers: PROVIDERS,
    choose: (prefer) => chooseBrowser({ prefer, playwrightExecutable: playwrightExecutable(), exists: existsSync, wsl: isWsl() }),
    runPage,
    log: (l) => console.log(l),
    error: (l) => console.error(l),
  }).then((code) => process.exit(code), (err) => { console.error(err); process.exit(2); });
}
