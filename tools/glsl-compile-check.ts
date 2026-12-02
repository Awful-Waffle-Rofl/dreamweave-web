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
 * Prints one line per program (with the GL info log of any failure) and exits 0 when every program passed and the control
 * failed, 1 when any program failed, the control compiled, or there was no WebGL2 context, 2 when no browser could be
 * started or the run exceeded its time limit. Pure parts: tools/lib/glsl-check.ts (selftest: tools/glsl-compile-check.selftest.ts).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import {
  BROWSER_FLAGS, brokenControl, buildCompilePage, chooseBrowser, parseDumpedDom, RESULT_ELEMENT_ID, verdict,
  type GlslPageResult, type GlslProgram, type GlslProgramProvider,
} from './lib/glsl-check.ts';
import { WATER_PROVIDER } from './lib/glsl-check-water.ts';

/** Every program provider. A new Enhanced patch adds its own here. */
export const PROVIDERS: readonly GlslProgramProvider[] = [WATER_PROVIDER];

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function isWsl(): boolean {
  try { return /microsoft/i.test(readFileSync('/proc/version', 'utf8')); } catch { return false; }
}

function playwrightExecutable(): string | null {
  try {
    const require = createRequire(import.meta.url);
    const { chromium } = require('playwright') as { chromium: { executablePath(): string } };
    return chromium.executablePath();
  } catch { return null; }
}

async function runPlaywright(html: string, timeoutMs: number): Promise<GlslPageResult> {
  const require = createRequire(import.meta.url);
  const { chromium } = require('playwright') as typeof import('playwright');
  const browser = await chromium.launch({ headless: true, timeout: timeoutMs, args: BROWSER_FLAGS.filter((f) => !f.startsWith('--headless')) });
  try {
    const page = await browser.newPage();
    await page.setContent(html, { timeout: timeoutMs });
    await page.waitForFunction((id) => (document.getElementById(id)?.textContent ?? '') !== '', RESULT_ELEMENT_ID, { timeout: timeoutMs });
    return JSON.parse(await page.locator(`#${RESULT_ELEMENT_ID}`).textContent() ?? '') as GlslPageResult;
  } finally {
    await browser.close();
  }
}

/** Windows Chrome or Edge through WSL interop: the page goes to a Windows temp folder and comes back via --dump-dom. */
function runWindows(executable: string, html: string, timeoutMs: number): GlslPageResult {
  const winTemp = spawnSync('cmd.exe', ['/c', 'echo %TEMP%'], { encoding: 'utf8', timeout: 20000 }).stdout.trim();
  if (!winTemp) throw new Error('glsl-check: could not read the Windows %TEMP% (WSL interop off?)');
  const linuxTemp = spawnSync('wslpath', ['-u', winTemp], { encoding: 'utf8' }).stdout.trim();
  const dir = mkdtempSync(join(linuxTemp, 'glsl-check-'));
  try {
    const page = join(dir, 'compile.html');
    writeFileSync(page, html);
    const winDir = spawnSync('wslpath', ['-w', dir], { encoding: 'utf8' }).stdout.trim();
    const url = `file:///${spawnSync('wslpath', ['-w', page], { encoding: 'utf8' }).stdout.trim().replace(/\\/g, '/')}`;
    const run = spawnSync(executable, [...BROWSER_FLAGS, `--user-data-dir=${winDir}\\profile`, '--virtual-time-budget=30000', '--dump-dom', url], {
      encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, cwd: dir,
    });
    if (run.error) throw run.error;
    return parseDumpedDom(run.stdout);
  } finally {
    // The profile can stay locked for a moment after the browser exits.
    for (let i = 0; i < 5; i++) {
      try { rmSync(dir, { recursive: true, force: true }); break; } catch { spawnSync('sleep', ['1']); }
    }
  }
}

async function main(): Promise<number> {
  if (process.argv.includes('--list')) {
    for (const p of PROVIDERS) console.log(`${p.id}: ${p.description}`);
    return 0;
  }
  const wanted = arg('provider');
  const providers = wanted ? PROVIDERS.filter((p) => p.id === wanted) : PROVIDERS;
  if (providers.length === 0) { console.error(`unknown provider '${wanted}' (--list)`); return 2; }
  const timeoutMs = Number(arg('timeout-ms') ?? 120000);
  const prefer = (arg('browser') ?? 'auto') as 'auto' | 'playwright' | 'windows';
  const choice = chooseBrowser({ prefer, playwrightExecutable: playwrightExecutable(), exists: existsSync, wsl: isWsl() });
  if (choice.kind === 'none') { console.error(`glsl-check: ${choice.reason}`); return 2; }

  const programs: GlslProgram[] = [];
  for (const p of providers) programs.push(...await p.programs());
  if (programs.length === 0) { console.error('glsl-check: the providers produced no program'); return 2; }
  programs.push(brokenControl(programs[programs.length - 1]));
  console.log(`glsl-check: ${programs.length - 1} programs from ${providers.map((p) => p.id).join(', ')} plus the control, on ${choice.kind} (${choice.executable})`);

  const html = buildCompilePage(programs);
  let page: GlslPageResult;
  const deadline = new Promise<never>((_, reject) => { const t = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs + 5000); t.unref(); });
  try {
    page = choice.kind === 'playwright'
      ? await Promise.race([runPlaywright(html, timeoutMs), deadline])
      : runWindows(choice.executable, html, timeoutMs);
  } catch (err) {
    console.error(`glsl-check: the browser run failed: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const v = verdict(page, programs);
  for (const l of v.lines) console.log(l);
  return v.exitCode;
}

// Run only as a script, so the module stays safe to import.
if (process.argv[1] && /glsl-compile-check\.ts$/.test(process.argv[1])) {
  main().then((code) => process.exit(code), (err) => { console.error(err); process.exit(2); });
}
