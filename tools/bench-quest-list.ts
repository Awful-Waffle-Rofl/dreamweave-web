/**
 * bench-quest-list: times the Quest List window at catalog scale in headless Chromium (playwright), with the real QuestLogPanel over
 * 1,200 synthetic entries of 4 reward lines each. No game server, no client, no dat files: esbuild bundles tools/bench-quest-list/entry.ts
 * into a scratch directory and one blank page runs it. Reports the median of 10 for the first render, one search apply (input + Enter) and one status refresh.
 *

 * NEEDS a Chromium that runs on the host: playwright rejects some distros (for example ubuntu26.04), and the headless shell then lacks libnspr4/libnss3/libasound until
 * the system packages are installed. Run it where `npx playwright install chromium` gives a browser that starts, or point CHROMIUM_PATH at one.
 *
 * Usage (from the repo root): npx tsx tools/bench-quest-list.ts            (needs a playwright chromium; see `npx playwright install chromium`)
 *   CHROMIUM_PATH=<binary> overrides the browser. --cpu N throttles the CPU N times (CDP), to stand in for a slower machine.
 */
import { build } from 'esbuild'; // resolved through tsx, which the repo declares and which depends on esbuild; not a direct devDependency (that would need a lockfile change)
import { chromium } from 'playwright';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const cpuArg = process.argv.indexOf('--cpu');
const cpu = cpuArg >= 0 ? Number(process.argv[cpuArg + 1]) : 1;
const dir = mkdtempSync(join(tmpdir(), 'bench-quest-list-'));
try {
  const out = join(dir, 'bench.js');
  await build({ entryPoints: [resolve(process.cwd(), 'tools/bench-quest-list/entry.ts')], bundle: true, format: 'iife', outfile: out, target: 'es2022', logLevel: 'error' });
  const browser = await chromium.launch({ ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    if (cpu > 1) { const c = await page.context().newCDPSession(page); await c.send('Emulation.setCPUThrottlingRate', { rate: cpu }); }
    await page.setContent('<!doctype html><html><body></body></html>');
    await page.addScriptTag({ content: readFileSync(out, 'utf8') });
    const r = await page.evaluate(() => (window as unknown as { runBench: () => Promise<unknown> }).runBench()) as Record<string, unknown>;
    const ua = await page.evaluate(() => navigator.userAgent);
    console.log(JSON.stringify({ browser: ua, cpuThrottle: cpu, ...r }, null, 1));
  } finally { await browser.close(); }
} finally { rmSync(dir, { recursive: true, force: true }); }
