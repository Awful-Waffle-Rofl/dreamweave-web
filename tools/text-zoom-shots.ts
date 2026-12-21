/**
 * text-zoom-shots - what in-game text looks like at several device pixel ratios in the two looks (Sharp = real fonts at the device ratio, Classic = the dat
 * bitmap fonts), as ONE contact sheet to review side by side. Sharp text, part 5 (parts 1-4: the fonts, VectorFontRenderer, the wiring and the Text setting).
 *
 * One login, then in ONE page session: for each text mode (set through the in-game Options > Configuration "Text" row, so the real setting path is exercised) and each
 * ratio (CDP Emulation.setDeviceMetricsOverride, the way tools/frontdoor-preview-shots.ts does it), a clip screenshot of each surface: the chat window (with lines in
 * it), the attributes panel, a hovered tooltip, an item appraisal and a focused text field. The 3D world canvas is hidden for the shots (a still, deterministic
 * backdrop; `--world` keeps it) and the profile's text mode is put back at the end.
 *
 * `--set art` shoots DAT panel art instead of text (inventory grid, window frame corner, spell bar, disc radar, a scrollbar, the stat-row list) at 0.9, 1, 1.1, 1.25, 1.5, 1.75 and 2, Sharp only (art does not follow the Text setting); `--set all` does both.
 * Output (<out>/<label>/): <surface>__<mode>__<dpr>.png per shot, contact-sheet.png (rows = surface x mode, columns = ratio, every shot at native size),
 * sheet-<surface>.png (the same, one surface each), manifest.json (per shot: size, the ratio the page reported, how many text canvases were vector or bitmap;
 * the A/A result) and aa/ (the A/A shots).
 *
 * A/A check: after the grid, the surface named by `--aa <surface>@<dpr>` (default attributes@1.5, Sharp) is shot twice back to back and once more after the whole
 * mode and ratio round trip, and the manifest records the differing pixels and the largest channel delta of each pair, so a difference in the sheet can be told
 * from noise. `--aa off` skips it.
 *
 * Run it through the sim queue (it serves its own dev page: the manager's page is a player build with no `window.__ac`):
 *   sim submit --class batch --no-page --budget 30m --source worktree:<abs path> --repo dreamweave-web --label text-zoom \
 *     --pull verification/text-zoom -- bash tools/acgl2-live-twin.sh npx tsx tools/text-zoom-shots.ts --label run1
 * A direct run outside the queue is refused (the live-stack lock and the account come from the queue); `--attended` overrides that for an owner at the keyboard.
 *
 *   npx tsx tools/text-zoom-shots.ts [--out dir] [--label L] [--dprs 1,1.25,2] [--modes sharp,classic] [--set text|art|all] [--surfaces chat,attributes,...] [--aa <surface>@<dpr>|off] [--world] [--noon] [--teleloc "@teleloc ..."]
 *   npx tsx tools/text-zoom-shots.ts --compose-only <folder>      (rebuild the sheets from the PNGs and manifest.json already in <folder>; uses a local Chromium)
 *
 * Exit codes: 0 done; 1 a capture or the run threw (the manifest and sheets are still written); 2 usage (or a preflight that could not run, from runLive); 3 a shot is missing, shows the
 * wrong look or ratio, a mode could not be set, or there is no contact sheet; 10 preflight skipped (runLive); 130 / 143 stopped by SIGINT / SIGTERM (the text mode is restored first); 75-78 as the other live tools.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import type { Browser, CDPSession, Page } from 'playwright';
import { adminCommand, enterWorld, gameUrl, launchBrowser, redactSecrets, sessionArgs } from './lib/game-session.ts';
import { runLive } from './lib/perf-preflight.ts';
import { refuseAttach } from './lib/perf-measure-lib.ts';
import { queueContext } from './lib/queue-context.ts';
import {
  buildManifest, describeFatal, dprText, exitCodeOf, failedShot, layoutSheet, parseArgs, parseInitialMode, pixelDiff, pngSize, shotProblem, sheetHtml, sheetRows, sheetSizeProblem, shotFileName,
  type AaResult, type Args, type Manifest, type PixelDiff, type ShotRecord, type SheetMode, type StoredMode,
} from './lib/text-zoom-sheet.ts';

const VIEWPORT = { width: 1280, height: 800 };
/** A tiki torch: a plain item to appraise when the character carries nothing. */
const FALLBACK_ITEM_WCID = 22857;
const CLIP_PAD = 4;

const CHAT_LINES: Array<{ text: string; color: string }> = [
  { text: 'The quick brown fox jumps over the lazy dog 0123456789.', color: '#ffffff' },
  { text: 'Sphinx of black quartz, judge my vow: gypsy, jumping, quizzical.', color: '#7fd1ff' },
  { text: 'You hit the Drudge Skulker for 42 points of slashing damage!', color: '#ffd24a' },
  { text: '[Allegiance] Tester says, "Meet at the Holtburg portal (xyz) at 7:30."', color: '#9cff9c' },
  { text: 'Your Arcane Lore is 250; Magic Defense 311 (+5%). Fill: ||| ... !!! ???', color: '#ff9c9c' },
];

const argv = process.argv.slice(2);

/** Page-side: the target element's box (CSS px), its ratio, and how its text canvases were drawn. `expr` evaluates to the element or null. */
const boxJs = (expr: string): string => `(() => {
  const el = (${expr});
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2) return null;
  const cs = el.tagName === 'CANVAS' ? [el] : Array.from(el.querySelectorAll('canvas'));
  let vector = 0;
  for (const c of cs) if (c.dataset && c.dataset.dwVtext === '1') vector++;
  return { x: r.left, y: r.top, w: r.width, h: r.height, canvases: cs.length, vector, bitmap: cs.length - vector, dpr: window.devicePixelRatio };
})()`;

/** Page-side: a stand-in element with this box (boxJs reads only its rect, tag and canvases). */
const rectJs = (l: string, t: string, w: string, h: string): string => `({ tagName: 'DIV', getBoundingClientRect: () => ({ left: ${l}, top: ${t}, width: ${w}, height: ${h} }), querySelectorAll: () => [] })`;
/** Page-side: a stand-in element covering the union of the elements `listExpr` evaluates to (null when none is visible). */
const unionJs = (listExpr: string): string => `(() => { const els = (${listExpr}).map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0); if (!els.length) return null; const l = Math.min(...els.map((r) => r.left)), t = Math.min(...els.map((r) => r.top)), rr = Math.max(...els.map((r) => r.right)), b = Math.max(...els.map((r) => r.bottom)); return ${rectJs('l', 't', 'rr - l', 'b - t')}; })()`;

interface Box { x: number; y: number; w: number; h: number; canvases: number; vector: number; bitmap: number; dpr: number }

/** The center of the first element matching `sel`, or null. */
async function centerOf(page: Page, sel: string): Promise<{ x: number; y: number } | null> {
  return page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return null; const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null; })()`) as Promise<{ x: number; y: number } | null>;
}

/** Polls `js` (page-side expression) until truthy; returns whether it became so within `ms`. */
async function until(page: Page, js: string, ms: number): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await page.evaluate(js).catch(() => false)) return true;
    await page.waitForTimeout(150);
  }
  return false;
}

const UI = 'window.__ac.gameUI';

class Session {
  private cdp: CDPSession | null = null;
  constructor(readonly page: Page, readonly outDir: string, readonly worldHidden: boolean) {}

  private async cdpSession(): Promise<CDPSession> {
    if (!this.cdp) this.cdp = await this.page.context().newCDPSession(this.page);
    return this.cdp;
  }

  private async applyDpr(dpr: number): Promise<void> {
    const cdp = await this.cdpSession();
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: VIEWPORT.width, height: VIEWPORT.height, deviceScaleFactor: dpr, mobile: false });
  }

  /** The device pixel ratio the page runs at from now on (CSS viewport unchanged). */
  async setDpr(dpr: number): Promise<void> {
    await this.applyDpr(dpr);
    const ok = await until(this.page, `Math.abs(window.devicePixelRatio - ${dpr}) < 1e-6`, 8000);
    if (!ok) console.error(`[text-zoom] devicePixelRatio did not become ${dpr}`);
    await this.page.waitForTimeout(1500); // the renderers redraw their canvases on the ratio change, the layout settles
  }

  /** Picks Sharp or Classic through the Options > Configuration "Text" row; returns whether the store holds it afterwards. */
  async setMode(mode: StoredMode): Promise<boolean> {
    const p = this.page;
    await p.evaluate(`(() => { const u = ${UI}; if (u.optionsPanelPage !== 'config') u.toggleOptionsPage('config'); })()`);
    const found = await until(p, `!!document.querySelector('[data-dw-text-modes] button[data-text-mode="${mode}"]')`, 5000);
    if (!found) { console.error('[text-zoom] the Text and art row was not found in Options > Configuration'); return false; }
    await p.evaluate(`document.querySelector('[data-dw-text-modes] button[data-text-mode="${mode}"]').click()`);
    await p.waitForTimeout(300);
    // The store writes nothing when the mode is already the current one (the default Sharp), so the lit button is the check, not the stored value.
    const lit = await p.evaluate(`document.querySelector('[data-dw-text-modes] button[data-text-mode="${mode}"]').classList.contains('dw-text-mode-lit')`) as boolean;
    await p.evaluate(`(() => { const u = ${UI}; if (u.optionsPanelPage === 'config') u.toggleOptionsPage('config'); })()`);
    await p.waitForTimeout(1200);
    return lit;
  }

  async hideWorld(hidden: boolean): Promise<void> {
    await this.page.evaluate((h) => {
      for (const c of document.querySelectorAll('canvas')) {
        const r = c.getBoundingClientRect();
        if (h && r.width >= window.innerWidth * 0.9 && r.height >= window.innerHeight * 0.9) { c.style.visibility = 'hidden'; c.dataset.tzsHidden = '1'; }
        else if (!h && c.dataset.tzsHidden) { c.style.visibility = ''; delete c.dataset.tzsHidden; }
      }
    }, hidden);
  }

  /** Clip-screenshots the element `expr` names; returns the record (file empty with a note when the element is missing). */
  private async shoot(surface: string, mode: SheetMode, dpr: number, expr: string, dir: string, name: string, pad = CLIP_PAD): Promise<ShotRecord> {
    const empty: ShotRecord = { surface, mode, dpr, file: '', width: 0, height: 0, reportedDpr: null, canvases: 0, vector: 0, bitmap: 0 };
    const box = await this.page.evaluate(boxJs(expr)) as Box | null;
    if (!box) return { ...empty, note: 'element not found or empty' };
    const x = Math.max(0, Math.floor(box.x - pad)), y = Math.max(0, Math.floor(box.y - pad));
    const w = Math.min(VIEWPORT.width - x, Math.ceil(box.x + box.w + pad) - x), h = Math.min(VIEWPORT.height - y, Math.ceil(box.y + box.h + pad) - y);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    // Straight through CDP: Playwright's own page.screenshot puts its own viewport emulation (ratio 1) back first, which would shoot every
    // surface but the first at ratio 1 and at CSS size. With the override held, the PNG comes out in device pixels (css size x ratio).
    await this.applyDpr(dpr);
    const cdp = await this.cdpSession();
    const img = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x, y, width: w, height: h, scale: 1 } });
    writeFileSync(path, Buffer.from(img.data, 'base64'));
    const size = pngSize(readFileSync(path));
    const problem = shotProblem(dpr, box.dpr, w, h, size?.width ?? 0, size?.height ?? 0);
    return { ...empty, file: name, width: size?.width ?? 0, height: size?.height ?? 0, reportedDpr: box.dpr, canvases: box.canvases, vector: box.vector, bitmap: box.bitmap, ...(problem ? { problem } : {}) };
  }

  private async closePanels(): Promise<void> {
    await this.page.mouse.move(VIEWPORT.width - 5, VIEWPORT.height - 5);
    await this.page.evaluate(`(() => { const u = ${UI}; if (u.hideExaminePanel) u.hideExaminePanel(); if (u.charPanelVisible) u.toggleCharPanel(); if (u.inventoryVisible) u.toggleInventory(); })()`);
    await this.page.waitForTimeout(500);
  }

  /** Captures one surface in the current mode and ratio into `dir` (default: the run folder). */
  async capture(surface: string, mode: SheetMode, dpr: number, dir = this.outDir, name = shotFileName(surface, mode, dpr)): Promise<ShotRecord> {
    const p = this.page;
    const rec = (r: Promise<ShotRecord>): Promise<ShotRecord> => r.catch((e) => failedShot(surface, mode, dpr, redactSecrets(`failed: ${String(e)}`).slice(0, 200)));
    switch (surface) {
      case 'chat':
        return rec(this.shoot(surface, mode, dpr, `${UI}.chatHandle && ${UI}.chatHandle.root`, dir, name));
      case 'attributes': {
        await this.closePanels();
        await p.evaluate(`(() => { const u = ${UI}; u.charPanelTab = 'attributes'; if (!u.charPanelVisible) u.toggleCharPanel(); else u.renderCharPanel(); })()`);
        await p.waitForTimeout(1200);
        const r = await rec(this.shoot(surface, mode, dpr, `${UI}.charPanel`, dir, name));
        await this.closePanels();
        return r;
      }
      case 'tooltip': {
        await this.closePanels();
        await p.evaluate(`(() => { const u = ${UI}; u.charPanelTab = 'attributes'; if (!u.charPanelVisible) u.toggleCharPanel(); else u.renderCharPanel(); })()`);
        await p.waitForTimeout(1200);
        const row = await centerOf(p, '[data-stat-row="attr:1"]');
        if (!row) { await this.closePanels(); return { surface, mode, dpr, file: '', width: 0, height: 0, reportedDpr: null, canvases: 0, vector: 0, bitmap: 0, note: 'no attribute row to hover' }; }
        await p.mouse.move(row.x + 30, row.y + 30);
        await p.mouse.move(row.x, row.y, { steps: 4 });
        const up = await until(p, `!!document.querySelector('.ac-dat-tooltip')`, 5000);
        const r = up ? await rec(this.shoot(surface, mode, dpr, `document.querySelector('.ac-dat-tooltip')`, dir, name)) : { surface, mode, dpr, file: '', width: 0, height: 0, reportedDpr: null, canvases: 0, vector: 0, bitmap: 0, note: 'the tooltip did not appear' };
        await this.closePanels();
        return r;
      }
      case 'appraisal': {
        await this.closePanels();
        await p.evaluate(`(() => { const u = ${UI}; if (!u.inventoryVisible) u.toggleInventory(); })()`);
        await p.waitForTimeout(1000);
        const cell = await centerOf(p, '[data-ac-item-surface="pack"]');
        if (!cell) { await this.closePanels(); return { surface, mode, dpr, file: '', width: 0, height: 0, reportedDpr: null, canvases: 0, vector: 0, bitmap: 0, note: 'no item in the pack to appraise' }; }
        await p.mouse.move(cell.x, cell.y, { steps: 3 });
        await p.mouse.click(cell.x, cell.y, { button: 'right' });
        const open = await until(p, `!!${UI}.examinePanel && ${UI}.examineCurrentPage === 'item'`, 8000);
        await p.waitForTimeout(1500); // the appraisal reply fills the page
        const r = open ? await rec(this.shoot(surface, mode, dpr, `${UI}.examinePanel`, dir, name)) : { surface, mode, dpr, file: '', width: 0, height: 0, reportedDpr: null, canvases: 0, vector: 0, bitmap: 0, note: `the examination window did not open ${await p.evaluate(`JSON.stringify({ panel: !!${UI}.examinePanel, page: ${UI}.examineCurrentPage, cells: document.querySelectorAll('[data-ac-item-surface="pack"]').length, inv: !!${UI}.inventoryVisible })`)}` };
        await this.closePanels();
        return r;
      }
      case 'textfield': {
        await this.closePanels();
        await p.click('#chat-input', { timeout: 5000 });
        await p.keyboard.type('Sharp text: gypsy jumping 0123 {[(quiz)]}', { delay: 5 });
        await p.waitForTimeout(400);
        const r = await rec(this.shoot(surface, mode, dpr, `document.getElementById('chat-input')`, dir, name, 8));
        await p.keyboard.press('Control+A');
        await p.keyboard.press('Delete');
        await p.evaluate(`document.activeElement && document.activeElement.blur && document.activeElement.blur()`);
        return r;
      }
      case 'invgrid':
      case 'scrollbar': {
        await this.closePanels();
        await p.evaluate(`(() => { const u = ${UI}; if (!u.inventoryVisible) u.toggleInventory(); })()`);
        await p.waitForTimeout(1500);
        const expr = surface === 'invgrid'
          ? unionJs(`Array.from(document.querySelectorAll('[data-ac-item-surface="pack"]')).slice(0, 24)`)
          : `(() => { const u = ${UI}; const cols = Array.from(u.datScrollbarBindings.keys()).filter((c) => { const r = c.getBoundingClientRect(); return c.isConnected && r.width > 0 && r.height > 20; }); return cols.find((c) => u.inventoryPanel && u.inventoryPanel.contains(c)) || cols[0] || null; })()`;
        const r = await rec(this.shoot(surface, mode, dpr, expr, dir, name, 6));
        await this.closePanels();
        return r;
      }
      case 'corner':
      case 'listbox': {
        await this.closePanels();
        await p.evaluate(`(() => { const u = ${UI}; u.charPanelTab = 'attributes'; if (!u.charPanelVisible) u.toggleCharPanel(); else u.renderCharPanel(); })()`);
        await p.waitForTimeout(1200);
        const expr = surface === 'corner'
          ? `(() => { const el = ${UI}.charPanel; if (!el) return null; const r = el.getBoundingClientRect(); return ${rectJs('r.left', 'r.top', '80', '80')}; })()`
          : unionJs(`Array.from(document.querySelectorAll('[data-stat-row]'))`);
        const r = await rec(this.shoot(surface, mode, dpr, expr, dir, name, 6));
        await this.closePanels();
        return r;
      }
      case 'spellbar': {
        // The bar is built but shown only in Magic combat mode: show it for the shot (a display change, not a combat-mode change) and hide it again.
        await p.evaluate(`(() => { const el = ${UI}.spellBarPanelEl; if (el) { el.dataset.tzsDisplay = el.style.display; el.style.display = 'block'; } })()`);
        try {
          await p.waitForTimeout(500);
          return await rec(this.shoot(surface, mode, dpr, `${UI}.spellBarPanelEl`, dir, name));
        } finally {
          await p.evaluate(`(() => { const el = ${UI}.spellBarPanelEl; if (el && el.dataset.tzsDisplay !== undefined) { el.style.display = el.dataset.tzsDisplay; delete el.dataset.tzsDisplay; } })()`).catch(() => undefined);
        }
      }
      case 'radar':
        return rec(this.shoot(surface, mode, dpr, `document.getElementById('hud-radar')`, dir, name));
      default:
        throw new Error(`unknown surface ${surface}`);
    }
  }

  /** Puts lines in the chat window (local echoes through the UI, nothing is sent), and an item to appraise when the pack is empty. */
  async setup(surfaces: readonly string[]): Promise<void> {
    const p = this.page;
    if (surfaces.includes('chat') || surfaces.includes('textfield')) {
      for (const l of CHAT_LINES) await p.evaluate(`${UI}.addSystemMessage(${JSON.stringify(l.text)}, ${JSON.stringify(l.color)})`);
      await p.waitForTimeout(800);
    }
    if (surfaces.includes('appraisal') || surfaces.includes('invgrid')) {
      await p.evaluate(`(() => { const u = ${UI}; if (!u.inventoryVisible) u.toggleInventory(); })()`);
      await p.waitForTimeout(1200);
      if (!(await centerOf(p, '[data-ac-item-surface="pack"]'))) {
        console.log(`[text-zoom] empty pack: @create ${FALLBACK_ITEM_WCID}`);
        await adminCommand(p, `@create ${FALLBACK_ITEM_WCID}`);
        await p.waitForTimeout(5000);
      }
      if (surfaces.includes('invgrid')) {
        // A grid with a few icons in it, not one.
        for (let i = 0; i < 5; i++) {
          const n = await p.evaluate(`document.querySelectorAll('[data-ac-item-surface="pack"]').length`) as number;
          if (n >= 6) break;
          await adminCommand(p, `@create ${FALLBACK_ITEM_WCID}`);
          await p.waitForTimeout(2000);
        }
      }
      await this.closePanels();
    }
  }
}

function readPng(path: string): { width: number; height: number; data: Uint8Array } {
  const png = PNG.sync.read(readFileSync(path));
  return { width: png.width, height: png.height, data: new Uint8Array(png.data) };
}

/** Builds contact-sheet.png and sheet-<surface>.png in `dir` from `shots`, in a fresh page of `browser`. */
export async function composeSheets(browser: Browser, dir: string, shots: ShotRecord[], args: Pick<Args, 'dprs' | 'modes' | 'surfaces'> & { surfaceDprs?: Record<string, number[]> }, title: string): Promise<string[]> {
  const written: string[] = [];
  const ctx = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 1 });
  try {
    const page = await ctx.newPage();
    const uri = (file: string): string => `data:image/png;base64,${readFileSync(join(dir, file)).toString('base64')}`;
    const jobs: Array<{ out: string; surfaces: string[] }> = [{ out: 'contact-sheet.png', surfaces: args.surfaces }, ...args.surfaces.map((s) => ({ out: `sheet-${s}.png`, surfaces: [s] }))];
    for (const job of jobs) {
      const layout = layoutSheet(shots, sheetRows(job.surfaces, args.modes), args.dprs, (surface, d) => (args.surfaceDprs?.[surface] ?? args.dprs).includes(d));
      const bad = sheetSizeProblem(layout);
      if (bad) { console.error(`[text-zoom] ${job.out}: ${bad}`); continue; }
      await page.setViewportSize({ width: layout.width, height: layout.height });
      await page.setContent(sheetHtml(layout, uri, `${title} - ${job.out === 'contact-sheet.png' ? 'all surfaces' : job.surfaces[0]}`), { waitUntil: 'load' });
      await page.screenshot({ path: join(dir, job.out), fullPage: true, timeout: 150_000 });
      written.push(job.out);
    }
  } finally {
    await ctx.close().catch(() => undefined);
  }
  return written;
}

async function composeOnly(folder: string): Promise<number> {
  const dir = resolve(folder);
  const mpath = join(dir, 'manifest.json');
  if (!existsSync(mpath)) { console.error(`text-zoom-shots: no manifest.json in ${dir}`); return 2; }
  const m = JSON.parse(readFileSync(mpath, 'utf8')) as Manifest;
  const browser = await launchBrowser();
  try {
    const written = await composeSheets(browser, dir, m.shots, m, 'text zoom');
    console.log(`[text-zoom] wrote ${written.join(', ')} in ${dir}`);
  } finally { await browser.close().catch(() => undefined); }
  return 0;
}

const diffText = (d: PixelDiff | null): string => (d === null ? 'not run' : !d.sameSize ? 'different sizes' : `${d.differing} px differ, max channel delta ${d.maxChannelDelta}`);

async function run(args: Args): Promise<number> {
  const dir = resolve(args.out, args.label);
  mkdirSync(dir, { recursive: true });
  const url = gameUrl({ cb: 'text-zoom-shots', role: 'perf' });
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'text-zoom-shots', needsStaff: true, viewport: VIEWPORT, settleMs: 6000, ...sessionArgs() });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(redactSecrets(String(e.message ?? e)).slice(0, 200)));
  const s = new Session(page, dir, !args.world);
  const shots: ShotRecord[] = [];
  const modeFailures: string[] = [];
  let aa: AaResult | null = null;
  let initialMode: StoredMode | null = null;
  let restored = false;
  /** Puts the profile's text mode back (the stored one, or Sharp when none was stored). Safe to call twice. */
  const restore = async (): Promise<void> => {
    if (restored) return;
    restored = true;
    await s.setMode(initialMode ?? 'sharp').catch(() => false);
    await s.setDpr(1).catch(() => undefined);
    if (!args.world) await s.hideWorld(false).catch(() => undefined);
  };
  // A sim cancel or budget kill in the middle of the Classic half must not leave the shared profile on Classic.
  const onSignal = (sig: NodeJS.Signals): void => {
    void Promise.race([restore(), new Promise((r) => setTimeout(r, 10_000))]).finally(() => process.exit(sig === 'SIGINT' ? 130 : 143));
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  let fatal = false; // a capture or the run itself threw: the exit code is 1 whatever the sheet shows
  let sheets: string[] = [];
  let manifest: Manifest | null = null;
  try {
    initialMode = parseInitialMode(await page.evaluate(`localStorage.getItem('dw.text.v1')`));
    await s.setDpr(1);
    if (args.teleloc) { await adminCommand(page, args.teleloc); await page.waitForTimeout(8000); }
    if (args.noon) { await page.evaluate(`window.acDebug.pinDayGroup && window.acDebug.pinDayGroup(0); window.acDebug.freezeTimeOfDay(0.5)`); await page.waitForTimeout(2500); }
    await s.setup(args.surfaces);
    if (!args.world) await s.hideWorld(true);
    const capture = async (surface: string, mode: SheetMode, dpr: number): Promise<ShotRecord> => {
      try { return await s.capture(surface, mode, dpr); } catch (e) { fatal = true; return failedShot(surface, mode, dpr, redactSecrets(`failed: ${String(e)}`).slice(0, 200)); }
    };
    for (const mode of args.modes) {
      if (!(await s.setMode(mode))) { modeFailures.push(mode); console.error(`[text-zoom] could not set the text mode to ${mode}`); }
      for (const dpr of args.dprs) {
        await s.setDpr(dpr);
        for (const surface of args.surfaces.filter((x) => (args.surfaceDprs[x] ?? args.dprs).includes(dpr))) {
          const r = await capture(surface, mode, dpr);
          shots.push(r);
          console.log(`[text-zoom] ${surface}/${mode}/${dprText(dpr)}: ${r.file ? `${r.width}x${r.height} px, canvases ${r.canvases} (vector ${r.vector}, bitmap ${r.bitmap}), page dpr ${r.reportedDpr}${r.problem ? ` PROBLEM ${r.problem}` : ''}` : `MISSING (${r.note})`}`);
        }
      }
    }
    if (args.aa && args.surfaces.includes(args.aa.surface)) {
      const mode: SheetMode = args.modes.includes('sharp') ? 'sharp' : args.modes[0];
      const aaDir = join(dir, 'aa');
      if (!(await s.setMode(mode))) modeFailures.push(mode);
      await s.setDpr(args.aa.dpr);
      const a = await s.capture(args.aa.surface, mode, args.aa.dpr, aaDir, 'a.png');
      const b = await s.capture(args.aa.surface, mode, args.aa.dpr, aaDir, 'b.png');
      const back = shots.find((x) => x.surface === args.aa!.surface && x.mode === mode && x.dpr === args.aa!.dpr && x.file !== '');
      const backToBack = a.file && b.file ? pixelDiff(readPng(join(aaDir, a.file)), readPng(join(aaDir, b.file))) : null;
      const afterRoundTrip = a.file && back ? pixelDiff(readPng(join(dir, back.file)), readPng(join(aaDir, a.file))) : null;
      aa = { surface: args.aa.surface, mode, dpr: args.aa.dpr, backToBack, afterRoundTrip };
      console.log(`[text-zoom] A/A ${args.aa.surface}/${mode}/${dprText(args.aa.dpr)}: back to back: ${diffText(backToBack)}; vs the grid shot after the round trip: ${diffText(afterRoundTrip)}`);
    }
  } catch (e) {
    fatal = true;
    console.error(`[text-zoom] run failed: ${describeFatal(e, redactSecrets)}`);
  } finally {
    await restore();
    manifest = buildManifest({ args, viewport: VIEWPORT, initialMode, shots, aa, modeFailures });
    try { writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...manifest, pageErrors: errors.slice(0, 20) }, null, 1)); } catch (e) { console.error(`[text-zoom] manifest failed: ${describeFatal(e, redactSecrets)}`); }
    try { sheets = await composeSheets(browser, dir, shots, args, `text zoom ${args.label}`); } catch (e) { console.error(`[text-zoom] sheet failed: ${describeFatal(e, redactSecrets).slice(0, 300)}`); }
    await browser.close().catch(() => undefined);
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
  }
  console.log(`[text-zoom] ${shots.filter((x) => x.file).length}/${shots.length} shots, sheets: ${sheets.join(', ') || 'none'}, wrote ${dir}`);
  if (manifest.missing.length) console.log(`[text-zoom] missing: ${manifest.missing.join(', ')}`);
  if (manifest.modeMismatches.length) console.log(`[text-zoom] mode mismatches: ${manifest.modeMismatches.join(', ')}`);
  if (manifest.shotProblems.length) console.log(`[text-zoom] shot problems: ${manifest.shotProblems.join('; ')}`);
  if (manifest.modeFailures.length) console.log(`[text-zoom] modes that could not be set: ${manifest.modeFailures.join(', ')}`);
  return fatal ? 1 : exitCodeOf(manifest, sheets);
}

async function main(): Promise<number> {
  const co = argv.indexOf('--compose-only');
  if (co >= 0) return composeOnly(argv[co + 1] ?? '');
  let args: Args;
  try { args = parseArgs(argv); } catch (e) { console.error(`text-zoom-shots: ${(e as Error).message}`); return 2; }
  const attended = argv.includes('--attended');
  const inQueue = !!queueContext();
  if (!inQueue && !attended) {
    console.error('text-zoom-shots: run this through the sim queue (it supplies the live-stack lock and the account); --attended is for an owner at the keyboard');
    return 2;
  }
  // Outside a grant an AC_ATTACH is somebody's unmuted browser: refused. Inside one it is the queue's own muted browser, which this tool uses (so refuseAttach is not called there: its
  // in-grant message says the tool ignores AC_ATTACH, which is not true here).
  if (!inQueue) refuseAttach('text-zoom-shots', argv);
  // The live-stack lock and the preflight (a grant that holds the locks stands in for both).
  return runLive(() => run(args), attended ? { idleMinSecs: 0 } : {});
}

main().then((c) => process.exit(c), (e) => { console.error(describeFatal(e, redactSecrets)); process.exit(1); });
