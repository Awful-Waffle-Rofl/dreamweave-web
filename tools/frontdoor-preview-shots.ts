/**
 * Front door preview screenshots: serve the preview dev page (tools/frontdoor-preview-dev.vite.config.ts) over a chargen set built from the local portal.dat,
 * open it in headless Chromium and save the doll canvas for a few heritage + sex pairs, zoomed out and in. Run the same command on two commits and compare
 * the PNGs (parent vs candidate). It needs the client dats and a Chromium; it never touches the game server.
 *
 *   npx tsx tools/frontdoor-preview-shots.ts --label <name> [--runs-dir <dir>] [--pairs 1:1,5:1,9:1,6:1]
 *
 * Output: <runs-dir>/<label>/<pair>-<zoom>.png and shots.json (status, console errors, canvas size and non-transparent pixel count per shot). Exit 0 when every
 * shot reached the ready state with no page error and a drawn canvas; 3 otherwise; 2 on usage or missing inputs.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

const argv = process.argv.slice(2);
const flag = (n: string, d: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : d; };
const label = flag('label', 'shots');
const runsDir = resolve(flag('runs-dir', 'runs-frontdoor'));
const pairs = flag('pairs', '1:1,5:1,9:1,6:1').split(',');
const REMOTE_CHROMIUM = '/opt/pw-browsers/chromium';

function findPortalDir(): string | null {
  for (const d of [process.env.ACJS_DAT_DIR ?? '', "/mnt/c/Turbine/Asheron's Call", `${process.env.HOME ?? ''}/ace-dats`]) {
    if (d && existsSync(join(d, 'client_portal.dat'))) return d;
  }
  return null;
}

async function waitUp(url: string, vite: ChildProcess): Promise<boolean> {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(url, { signal: AbortSignal.timeout(5000) })).ok) return true; } catch { /* not yet */ }
    if (vite.exitCode !== null) return false;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

async function main(): Promise<number> {
  const dats = findPortalDir();
  if (!dats) { console.log('no dats (ACJS_DAT_DIR, /mnt/c/Turbine/Asheron\'s Call, ~/ace-dats)'); return 2; }
  const setDir = mkdtempSync(join(tmpdir(), 'dw-chargen-set-'));
  const built = spawnSync('npx', ['tsx', 'tools/build-chargen-set.ts', '--portal', join(dats, 'client_portal.dat'), '--out', setDir], { stdio: 'inherit' });
  if (built.status !== 0) { console.log(`build-chargen-set failed (${built.status})`); return 2; }
  const port = 3500 + Math.floor(Math.random() * 400);
  const vite = spawn('node', ['node_modules/.bin/vite', '--config', 'tools/frontdoor-preview-dev.vite.config.ts', '--port', String(port), '--strictPort'], {
    env: { ...process.env, DW_CHARGEN_SET_DIR: setDir, VITE_ACJS_EDITION: 'dreamweave' }, stdio: 'ignore',
  });
  try {
    const base = `http://localhost:${port}`;
    if (!(await waitUp(`${base}/`, vite))) { console.log('vite did not come up'); return 2; }
    const out = join(runsDir, label);
    mkdirSync(out, { recursive: true });
    // Inside a sim grant (AC_ATTACH) the granted browser is attached (its machine's real GPU); otherwise a Chromium is launched.
    const attach = (process.env.AC_ATTACH ?? '').trim();
    const browser = attach
      ? await chromium.connectOverCDP(attach)
      : await chromium.launch({
        args: ['--enable-unsafe-swiftshader', '--mute-audio', '--ignore-gpu-blocklist'],
        ...(existsSync(REMOTE_CHROMIUM) ? { executablePath: REMOTE_CHROMIUM } : {}),
      });
    const context = attach ? (browser.contexts()[0] ?? await browser.newContext()) : null;
    const results: Array<Record<string, unknown>> = [];
    let ok = true;
    try {
      for (const pair of pairs) {
        for (const zoom of [0, 4]) {
          const page = context ? await context.newPage() : await browser.newPage({ viewport: { width: 900, height: 900 } });
          const errors: string[] = [];
          page.on('pageerror', (e) => errors.push(String(e.message ?? e)));
          page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
          await page.goto(`${base}/src/dreamweave/frontdoor/preview/dev/index.html?pair=${pair}&zoom=${zoom}`);
          let status = 'none';
          for (let i = 0; i < 60; i++) {
            status = await page.evaluate(`(() => { const p = window.__dwPreview; return p && p.state.status ? p.state.status.state : 'none'; })()`) as string;
            if (status === 'ready' || status === 'partial' || status === 'unavailable') break;
            await page.waitForTimeout(1000);
          }
          await page.waitForTimeout(3000); // the idle animation settles, the DefaultScript emitters run
          const canvas = page.locator('#doll');
          const name = `${pair.replace(':', '-')}-zoom${zoom}`;
          await canvas.screenshot({ path: join(out, `${name}.png`) });
          const stats = await page.evaluate(`(() => {
            const c = document.getElementById('doll');
            const ctx = c.getContext('2d');
            let drawn = -1;
            if (ctx) { const d = ctx.getImageData(0, 0, c.width, c.height).data; drawn = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) drawn++; }
            return { width: c.width, height: c.height, drawn };
          })()`) as { width: number; height: number; drawn: number };
          const good = (status === 'ready' || status === 'partial') && errors.length === 0 && stats.drawn !== 0;
          if (!good) ok = false;
          results.push({ pair, zoom, status, errors, ...stats, good });
          await page.close();
        }
      }
    } finally {
      if (attach) await browser.close().catch(() => undefined); else await browser.close();
    }
    writeFileSync(join(out, 'shots.json'), JSON.stringify(results, null, 1) + '\n');
    for (const r of results) console.log(JSON.stringify(r));
    return ok ? 0 : 3;
  } finally {
    vite.kill();
  }
}

main().then((c) => { console.log(`SHOTS_EXIT=${c}`); process.exit(c); }, (e) => { console.log(`SHOTS_EXIT=2 ${(e as Error).message}`); process.exit(2); });
