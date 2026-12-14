/**
 * acgl2-dungeon3d-live-probe: the Dungeon 3D View (dreamweave/dungeon3d) in the REAL client, drawn by acgl2.
 *
 *   sim submit --class batch --no-page --account simb01 --mem 5 --budget 25m --source commit:<sha> --repo dreamweave-web --pull runs-acgl2 --label d3d-live \
 *     -- bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-dungeon3d-live-probe.ts [--scenario dungeon-1] [--label d3d] [--runs-dir runs-acgl2]
 *
 * Sequence: goto the scenario (a dungeon), settle, switch acgl2 on and wait for it to build, wait for the dungeon map, press the radar's Dungeon 3D button, let the view
 * draw for a few seconds, then read the window: the canvas is a 2D canvas (the scene view reads its offscreen image back into it), so it is saved straight as a PNG
 * (`<label>/dungeon3d.png`), with the label count, the blank notice, the canvas size and the page console. Then it presses the button again (the view closes and gives its
 * viewport back) and reads that the window is gone. Output: `<runs-dir>/<label>/dungeon3d.json`. Exit 0 when the window drew (not blank, a non-empty image), 3 when the page
 * could not be driven, 4 when it opened blank or empty.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';

const CAPTURE_CONSOLE_JS = `(() => {
  const m = window.__d3dProbeMsgs = [];
  for (const k of ['error', 'warn']) { const o = console[k].bind(console); console[k] = (...a) => { try { m.push({ type: k, text: a.map(String).join(' ').slice(0, 600) }); } catch (e) {} o(...a); }; }
  window.addEventListener('error', (e) => m.push({ type: 'pageerror', text: String(e.message).slice(0, 600) }));
  window.addEventListener('unhandledrejection', (e) => m.push({ type: 'rejection', text: String(e.reason).slice(0, 600) }));
})()`;

const CLICK_BUTTON_JS = `(() => { const b = document.querySelector('[data-dungeon3d-button]'); if (!b) return { found: false }; b.click(); return { found: true, disabled: !!b.disabled, hidden: b.hidden === true || getComputedStyle(b).display === 'none' }; })()`;

/** The window as the page has it: the canvas image (data URL), its pixels' spread, the labels and the notice. */
const READ_WINDOW_JS = `(() => {
  const root = document.querySelector('[data-d3-root]');
  if (!root) return { open: false };
  const c = root.querySelector('canvas');
  const blank = root.querySelector('[data-d3-blank]');
  const labels = root.querySelectorAll('[data-d3-label]');
  let lit = 0, total = 0, url = null;
  if (c && c.width > 0 && c.height > 0) {
    const ctx = c.getContext('2d');
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    for (let i = 0; i < d.length; i += 16) { total++; if (d[i] > 8 || d[i + 1] > 8 || d[i + 2] > 8) lit++; }
    url = c.toDataURL('image/png');
  }
  const sub = root.querySelector('[data-d3-sub]'), note = root.querySelector('[data-d3-note]');
  return { open: true, sub: sub ? sub.textContent : null, note: note ? note.textContent : null, width: c ? c.width : 0, height: c ? c.height : 0, lit, total, blankShown: !!blank && getComputedStyle(blank).display !== 'none', labels: labels.length, url };
})()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'dungeon-1'), label = flag('label', 'd3d');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000'));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const out: Record<string, unknown> = { scenario: scenarioName };
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[d3d] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      await page.evaluate(CAPTURE_CONSOLE_JS);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.setAcgl2 === 'function' && window.__ac)`);
      if (!has) { log('[d3d] the page has no acDebug.setAcgl2 (a player build)'); return 3; }
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[d3d] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) { log('[d3d] the game loop callback was not found'); return 3; }
      await page.evaluate(`window.acDebug.setAcgl2(true)`);
      let built = false;
      for (let i = 0; i < 40 && !built; i++) {
        await page.waitForTimeout(1000);
        built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
      }
      out.built = built;
      // The dungeon map is built from the cells the radar has seen: give it time, then press the button (it may be hidden until the map exists).
      let pressed: { found: boolean; disabled?: boolean; hidden?: boolean } = { found: false };
      for (let i = 0; i < 20; i++) {
        await page.waitForTimeout(1500);
        pressed = await page.evaluate(CLICK_BUTTON_JS) as typeof pressed;
        if (!pressed.found) continue;
        await page.waitForTimeout(500);
        const w = await page.evaluate(`!!document.querySelector('[data-d3-root]')`) as boolean;
        if (w) break;
      }
      out.button = pressed;
      // The mesh builds in idle slices over frames: the window's sub line ("Floor n of m") says it exists. Wait for it (bounded), then let it draw.
      for (let i = 0; i < 30; i++) {
        const sub = await page.evaluate(`(() => { const e = document.querySelector('[data-d3-sub]'); return e ? e.textContent : null; })()`) as string | null;
        if (sub) break;
        await page.waitForTimeout(2000);
      }
      await page.waitForTimeout(3000);
      const first = await page.evaluate(READ_WINDOW_JS) as Record<string, unknown> & { url?: string | null };
      if (typeof first.url === 'string' && first.url.startsWith('data:image/png;base64,')) writeFileSync(join(dir, 'dungeon3d.png'), Buffer.from(first.url.slice(22), 'base64'));
      delete first.url;
      out.window = first;
      // Orbit by a wheel notch (zoom) and read again: the view redraws on camera change.
      await page.evaluate(`(() => { const c = document.querySelector('[data-d3-root]'); if (c) c.dispatchEvent(new WheelEvent('wheel', { deltaY: -240, bubbles: true, cancelable: true })); })()`);
      await page.waitForTimeout(2500);
      const second = await page.evaluate(READ_WINDOW_JS) as Record<string, unknown> & { url?: string | null };
      if (typeof second.url === 'string' && second.url.startsWith('data:image/png;base64,')) writeFileSync(join(dir, 'dungeon3d-zoom.png'), Buffer.from(second.url.slice(22), 'base64'));
      delete second.url;
      out.windowAfterWheel = second;
      out.acgl2 = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return i ? { built: !!i.built, healthOk: !!i.healthOk, sceneViews: i.sceneViews } : null; })()`);
      await page.evaluate(CLICK_BUTTON_JS);
      await page.waitForTimeout(1500);
      out.closed = !(await page.evaluate(`!!document.querySelector('[data-d3-root]')`));
      out.console = await page.evaluate(`window.__d3dProbeMsgs || []`);
      writeFileSync(join(dir, 'dungeon3d.json'), JSON.stringify(out, null, 2));
      log(`[d3d] ${JSON.stringify({ button: out.button, window: out.window, afterWheel: out.windowAfterWheel, closed: out.closed })}`);
      const w = out.window as { open?: boolean; blankShown?: boolean; lit?: number };
      return w.open && !w.blankShown && (w.lit ?? 0) > 0 ? 0 : 4;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-dungeon3d-live-probe\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[d3d] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
