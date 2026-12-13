/**
 * acgl2-owner-bugs-probe: one shot per arm at one scenario, to see what a view draws under three, acgl2 (three still drawing the rest) and acgl2 threeOff (acgl2 alone),
 * and what the cell feed and the host's building gates say about it. The 2026-12-13 owner reports: a building interior missing when looked at from outside, and an object
 * that renders hollow.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-owner-bugs-probe.ts --scenario owner-bug-seethrough --label seethrough [--arms three,acgl2,threeoff] [--settle-ms 8000]
 *
 * Arms: `asis` = acgl2 on with every knob as the URL params set them (use --param for the knobs); `three` = acgl2 off; `acgl2` = acgl2 on with three still in the frame; `threeoff` = acgl2 on, `knobs.threeOff` and `knobs.shadow` set (the owner's
 * `?acgl2=1&acgl2threeoff=1&acgl2shadow=1`). Output: `<runs-dir>/<label>/owner-bugs-probe.json` (per arm: the acgl2 cell frame record, the host's surface cell state,
 * the doorways within 80 m of the camera, the camera) and `<arm>.png`. Exit 0, or 3 when the page has no acgl2 contract.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';

const FRAMES_JS = (n: number): string => `(() => { const T = window.__twin; if (!T || typeof T.loop !== 'function') return false; const realRaf = window.requestAnimationFrame;
  for (let i = 0; i < ${n}; i++) { window.requestAnimationFrame = () => 0; try { T.loop(performance.now()); } finally { window.requestAnimationFrame = realRaf; } } return true; })()`;

/** Page task: run `warm` frames of the game loop and return the last one as a PNG data URL (screen orientation). */
const shotTask = (warm: number): string => `(() => {
  const T = window.__twin, sm = window.__ac.sceneManager, gl = sm.renderer.getContext();
  if (!T || typeof T.loop !== 'function') return null;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, realRaf = window.requestAnimationFrame;
  const hadOwn = Object.prototype.hasOwnProperty.call(sm, 'render'), prev = sm.render;
  let buf = null;
  sm.render = function () { const r = prev.apply(this, arguments); if (buf) gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf); return r; };
  try {
    for (let i = 0; i <= ${warm}; i++) {
      if (i === ${warm}) buf = new Uint8Array(w * h * 4);
      window.requestAnimationFrame = () => 0;
      try { T.loop(performance.now()); } finally { window.requestAnimationFrame = realRaf; }
    }
  } finally { if (hadOwn) sm.render = prev; else delete sm.render; }
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d'), img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) img.data.set(buf.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
  ctx.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
})()`;

/** What the page says about the cell frame and the host's building gates (the doorways within 80 m of the camera, AC world coordinates). */
const READ_JS = `(() => {
  const ac = window.__ac, d = window.acDebug, h = ac.acgl2, inst = h && h.debugInstance && h.debugInstance(), w = inst && inst.world;
  const cam = ac.sceneManager.camera, cx = cam.matrixWorld.elements[12], cy = cam.matrixWorld.elements[14];
  const doors = typeof d.doorways === 'function' ? d.doorways().filter((g) => Math.hypot(g.x - cx, g.y - cy) < 80) : null;
  return { enabled: h ? !!h.enabled : null, knobs: h ? { threeOff: h.knobs.threeOff, shadow: h.knobs.shadow } : null,
    cellFrame: inst && inst.cellFrameRecord ? JSON.parse(JSON.stringify(inst.cellFrameRecord)) : null,
    world: w ? { cellMode: w.cellFrameMode, cellFrameActive: w.cellFrameActive, landscapeDraws: w.landscapeDraws, drawnCells: w.drawnCellCount } : null,
    surface: typeof d.surfaceCellState === 'function' ? d.surfaceCellState() : null, doorways: doors,
    camera: [cx, cy, cam.matrixWorld.elements[13]], info: d.acgl2Info ? d.acgl2Info() : null };
})()`;

type Arm = 'three' | 'acgl2' | 'threeoff' | 'asis';
const setArmJs = (arm: Arm): string => `(() => {
  const d = window.acDebug, k = window.__ac.acgl2.knobs;
  if ('${arm}' === 'three') { d.setAcgl2(false); return true; }
  d.setAcgl2(true);
  if ('${arm}' === 'asis') return true; // acgl2 on, every knob as the page URL left it
  k.threeOff = '${arm}' === 'threeoff'; k.shadow = '${arm}' === 'threeoff';
  return true;
})()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'owner-bug-seethrough'), label = flag('label', 'owner-bugs');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000'));
  const arms = flag('arms', 'three,acgl2,threeoff').split(',') as Arm[];
  const evalFile = flag('eval-file', '');
  const extra = evalFile ? readFileSync(resolve(evalFile), 'utf8') : flag('eval', '');
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const out: Record<string, unknown> = { scenario: scenarioName, arms: {} };
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[ownerbugs] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.setAcgl2 === 'function' && window.__ac && window.__ac.acgl2)`);
      if (!has) { log('[ownerbugs] the page has no acgl2 contract'); return 3; }
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[ownerbugs] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) { log('[ownerbugs] the game loop callback was not found'); return 3; }
      const png = (u: unknown): Buffer => Buffer.from(String(u).replace(/^data:image\/png;base64,/, ''), 'base64');
      let builtOnce = false;
      for (const arm of arms) {
        await page.evaluate(setArmJs(arm));
        if (arm !== 'three' && !builtOnce) {
          for (let i = 0; i < 40 && !builtOnce; i++) {
            await page.waitForTimeout(1000);
            builtOnce = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
          }
          out.built = builtOnce;
          await page.waitForTimeout(8000);
        }
        await page.evaluate(FRAMES_JS(10));
        writeFileSync(join(dir, `${arm}.png`), png(await page.evaluate(shotTask(6))));
        const rec = await page.evaluate(READ_JS) as Record<string, unknown>;
        if (extra) rec.extra = await page.evaluate(extra);
        if (extra) console.log('[ownerbugs] extra ' + arm + ' ' + JSON.stringify(rec.extra));
        (out.arms as Record<string, unknown>)[arm] = rec;
        log(`[ownerbugs] ${arm}: shot written`);
      }
      await page.evaluate(`window.acDebug.setAcgl2(false)`);
      writeFileSync(join(dir, 'owner-bugs-probe.json'), JSON.stringify(out, null, 2) + '\n');
      log(`[ownerbugs] wrote ${join(dir, 'owner-bugs-probe.json')}`);
      return 0;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-owner-bugs-probe\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[ownerbugs] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
