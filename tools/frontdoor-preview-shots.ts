/**
 * Front door preview screenshots: serve the preview dev page (tools/frontdoor-preview-dev.vite.config.ts) over a chargen set built from the local portal.dat,
 * open it in headless Chromium and save the doll canvas for a few heritage + sex pairs, zoomed out and in. Run the same command on two commits and compare
 * the PNGs (parent vs candidate). It needs the client dats and a Chromium; it never touches the game server.
 *
 *   npx tsx tools/frontdoor-preview-shots.ts --label <name> [--runs-dir <dir>] [--pairs 1:1,5:1,9:1,6:1]
 *
 * Output: <runs-dir>/<label>/<pair>-<zoom>.png and shots.json (status, console errors, the URLs that answered 404, canvas size and non-transparent pixel count per
 * shot). Exit 0 when every shot reached the ready state with no page error and a drawn canvas; 3 otherwise; 2 on usage or missing inputs. A 404 for /favicon.ico (the
 * dev page has no icon link) is not an error. The browser's own favicon fetch is not a page request, so `page.on('response')` never sees it (`notFound` stays empty for
 * it): it is identified by elimination instead. Where the page carries no icon link and a direct fetch of /favicon.ico answers 404, ONE "Failed to load resource ... 404"
 * console error per page is attributed to it; a page that has the icon link (the candidate's dev page does: `href="data:,"`) gets no such allowance, so a 404 there is real.
 * shots.json records `iconLink` and `faviconStatus` per shot, and the GL renderer string.
 *
 *   --probe    per pair (zoom 0): the emitters the figure's DefaultScript started (info id, part, offset), whether each is live after the settle, the resident-store misses
 *              taken after the first draw, and the GL renderer string. Needs the candidate's `debug.view()`; the parent has none and records only the misses.
 *   --bg CSS   the doll canvas's own background colour, shown through its transparent pixels (edge fringe and additive glow over empty background read against it).
 *   --dpr N    the page's device pixel ratio (CDP override when attached, else the launched page's): the doll canvas is css size x N.
 *   --idle     per pair (zoom 0): the kit's OWN idle redraw for 5 s with every `view.draw` timed through a wrapper: calls, calls per second, mean call ms, mean and p95
 *              interval between calls (a GPU-bound frame stretches the interval past the display's 16.7 ms), and the canvas size.
 *   --timing   per pair (zoom 0): `view.draw` over 300 frames at 480x640 (device pixel ratio 1) and 960x1280 (2): total ms mean/p95/max, the share spent in
 *              `readPixels` and `putImageData` (their prototypes are wrapped for the run) and `syncedFrameMs` (300 more draws ended by a one-pixel `getImageData`:
 *              the frame cost with the GPU queue drained, which a path with no readback hides from the per-call figures). The doll canvas is resized for it, so it runs after the screenshots.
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
const probe = argv.includes('--probe');
const timing = argv.includes('--timing');
const idle = argv.includes('--idle');
const bg = flag('bg', ''); // a CSS colour for the doll canvas's own background (what the transparent pixels show over): '#ffffff', '#000000'
const dpr = Number(flag('dpr', '1'));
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

/** The probe: what the figure's script started, the live state, the resident misses since the last take, the renderer. Runs in the page. */
const PROBE_JS = `(() => {
  const p = window.__dwPreview && window.__dwPreview.preview;
  const out = { renderer: '', started: null, live: null, misses: null };
  try { const c = document.createElement('canvas').getContext('webgl2'); const e = c && c.getExtension('WEBGL_debug_renderer_info'); out.renderer = e ? String(c.getParameter(e.UNMASKED_RENDERER_WEBGL)) : 'n/a'; } catch (e) { out.renderer = 'error'; }
  if (!p) return out;
  const d = p.debug;
  try { out.misses = d.fetcher.resident.takeMisses().map((m) => ({ id: '0x' + (m.id >>> 0).toString(16), known: !!m.known })); } catch (e) { out.misses = 'error ' + e; }
  if (typeof d.effectsStarted === 'function') {
    const v = typeof d.view === 'function' ? d.view() : null;
    out.started = d.effectsStarted().map((s) => ({ info: '0x' + (s.emitterInfoId >>> 0).toString(16), part: s.part, offset: s.offset, live: v ? v.emitterLive(s.handle) : null }));
  }
  return out;
})()`;

/** The kit's own idle redraw for 5 s, with `view.draw` wrapped. Runs in the page. */
const IDLE_JS = `(async () => {
  const p = window.__dwPreview && window.__dwPreview.preview;
  const v = p && typeof p.debug.view === 'function' ? p.debug.view() : null;
  if (!v) return { error: 'no view' };
  const canvas = document.getElementById('doll');
  const orig = v.draw.bind(v);
  const starts = [], durs = [];
  v.draw = (c) => { const t = performance.now(); try { return orig(c); } finally { starts.push(t); durs.push(performance.now() - t); } };
  await new Promise((r) => setTimeout(r, 5000));
  v.draw = orig;
  const iv = []; for (let i = 1; i < starts.length; i++) iv.push(starts[i] - starts[i - 1]);
  iv.sort((a, b) => a - b);
  const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
  return { canvas: canvas.width + 'x' + canvas.height, dpr: window.devicePixelRatio, calls: starts.length, callsPerSec: +(starts.length / 5).toFixed(1), meanCallMs: +mean(durs).toFixed(3), meanIntervalMs: +mean(iv).toFixed(2), p95IntervalMs: iv.length ? +iv[Math.floor(iv.length * 0.95)].toFixed(2) : 0 };
})()`;

/** 300 draws of the doll's view at two canvas sizes, with readPixels and putImageData timed through wrapped prototypes. Runs in the page. */
const TIMING_JS = `(async () => {
  const p = window.__dwPreview && window.__dwPreview.preview;
  const v = p && typeof p.debug.view === 'function' ? p.debug.view() : null;
  if (!v) return { error: 'no view' };
  const canvas = document.getElementById('doll');
  let rp = 0, pu = 0;
  const gp = WebGL2RenderingContext.prototype, cp = CanvasRenderingContext2D.prototype;
  const rpOrig = gp.readPixels, puOrig = cp.putImageData;
  gp.readPixels = function (...a) { const t = performance.now(); try { return rpOrig.apply(this, a); } finally { rp += performance.now() - t; } };
  cp.putImageData = function (...a) { const t = performance.now(); try { return puOrig.apply(this, a); } finally { pu += performance.now() - t; } };
  const out = {};
  try {
    for (const [name, w, h] of [['dpr1', 480, 640], ['dpr2', 960, 1280]]) {
      canvas.width = w; canvas.height = h;
      for (let i = 0; i < 20; i++) v.draw(canvas); // warm-up
      rp = 0; pu = 0;
      const ms = [];
      for (let i = 0; i < 300; i++) { const t = performance.now(); v.draw(canvas); ms.push(performance.now() - t); }
      ms.sort((a, b) => a - b);
      const sum = ms.reduce((a, b) => a + b, 0);
      // The per-call figures above are CPU time on the page: with no readback the GPU work is still queued when draw returns. The synced figure ends the batch with a
      // one-pixel getImageData of the doll canvas (it waits for everything drawn into it), so it is the cost of a frame end to end, queue and all.
      const rp1 = rp, pu1 = pu; // the 300 timed draws only: the synced batch below adds to the same counters
      const ctx2d = canvas.getContext('2d');
      const t0 = performance.now();
      for (let i = 0; i < 300; i++) v.draw(canvas);
      if (ctx2d) ctx2d.getImageData(0, 0, 1, 1);
      const syncedMs = +((performance.now() - t0) / 300).toFixed(3);
      out[name] = { size: w + 'x' + h, frames: ms.length, meanMs: +(sum / ms.length).toFixed(3), p95Ms: +ms[Math.floor(ms.length * 0.95)].toFixed(3), maxMs: +ms[ms.length - 1].toFixed(3), readPixelsMeanMs: +(rp1 / ms.length).toFixed(3), putImageDataMeanMs: +(pu1 / ms.length).toFixed(3), syncedFrameMs: syncedMs };
    }
  } finally { gp.readPixels = rpOrig; cp.putImageData = puOrig; }
  return out;
})()`;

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
          const page = context ? await context.newPage() : await browser.newPage({ viewport: { width: 900, height: 900 }, deviceScaleFactor: dpr });
          const errors: string[] = [];
          const notFound: string[] = [];
          if (dpr !== 1 && attach) { const cdp = await context!.newCDPSession(page); await cdp.send('Emulation.setDeviceMetricsOverride', { width: 900, height: 900, deviceScaleFactor: dpr, mobile: false }); }
          page.on('pageerror', (e) => errors.push(String(e.message ?? e)));
          page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
          page.on('response', (r) => { if (r.status() === 404) notFound.push(new URL(r.url()).pathname); });
          await page.goto(`${base}/src/dreamweave/frontdoor/preview/dev/index.html?pair=${pair}&zoom=${zoom}`);
          let status = 'none';
          for (let i = 0; i < 60; i++) {
            status = await page.evaluate(`(() => { const p = window.__dwPreview; return p && p.state.status ? p.state.status.state : 'none'; })()`) as string;
            if (status === 'ready' || status === 'partial' || status === 'unavailable') break;
            await page.waitForTimeout(1000);
          }
          await page.waitForTimeout(3000); // the idle animation settles, the DefaultScript emitters run
          if (bg) await page.evaluate(`document.getElementById('doll').style.background = ${JSON.stringify(bg)}`);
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
          // The browser's own favicon request 404s once per profile and logs "Failed to load resource": not the page's error. Any other 404 stays one.
          const seenBeforeProbe = [...errors]; // the probe's own fetch of /favicon.ico below logs a console 404 of its own: it must not count
          const iconInfo = await page.evaluate(`(async () => ({ iconLink: !!document.querySelector('link[rel~="icon"]'), faviconStatus: await fetch('/favicon.ico').then((r) => r.status, () => -1) }))()`) as { iconLink: boolean; faviconStatus: number };
          let favicons = notFound.filter((u) => u === '/favicon.ico').length + (!iconInfo.iconLink && iconInfo.faviconStatus === 404 ? 1 : 0);
          const realErrors = seenBeforeProbe.filter((e) => { if (favicons > 0 && /Failed to load resource.*404/.test(e)) { favicons--; return false; } return true; });
          const extra: Record<string, unknown> = {};
          if (probe && zoom === 0) extra.probe = await page.evaluate(PROBE_JS);
          if (idle && zoom === 0) extra.idle = await page.evaluate(IDLE_JS);
          if (timing && zoom === 0) extra.timing = await page.evaluate(TIMING_JS);
          const good = (status === 'ready' || status === 'partial') && realErrors.length === 0 && stats.drawn !== 0;
          if (!good) ok = false;
          results.push({ pair, zoom, status, errors: realErrors, notFound, ...iconInfo, ...stats, good, ...extra });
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
