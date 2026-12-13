/**
 * acgl2-sky-default-probe: the live pixel check for the M6 step 3 sky defaults (debug build). In one frozen game state (time, Date and Math.random pinned for each shot) it renders
 *   default  - acgl2 with the sky knobs exactly as the page parsed them (no sky parameter: the shipped defaults),
 *   default2 - the same again (the noise control),
 *   forced   - the four sky knobs (`sky`, `skyClouds`, `skyDetail`, `skyVeil`) set true (the run this task replaced: the takeover forced on),
 *   off      - the four set false (three draws the gradient, the pre-pass and the Enhanced layers),
 * then compares default against forced (expect 0 differing pixels), against default2 (the noise floor) and against off (what the takeover changes). A whole frame is NOT repeatable
 * here (the player and the world animate on the game's own tick, not on the pinned clock), so the same four shots are taken again with `knobs.stopAfter = 'sky'` (the frame is the clear
 * and the sky only: nothing animates in it), and THOSE are the verdict (`sky*` keys); the whole-frame numbers are reported as context beside their own noise floor. Output:
 * `<runs-dir>/<label>/sky-default.json` and `shot-<name>.png`. Exit 0, 3 when the page has no acgl2 contract.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-sky-default-probe.ts --scenario eastham-square-classic --label skydef-classic [--param acgl2threeoff=1]
 *
 * `--param k=v` goes to the page URL (as for the other probes): `--param acgl2sky=0` makes the page's own default the opt-out, which shows that the frozen frames discriminate.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';

/** Page task: run `warm` frames of the game loop with the clock and the random stream pinned, keep the last frame's pixels in window.__shots[slot] and return it as a PNG data URL. */
export const shotTask = (warm: number, slot: string): string => `(() => {
  const T = window.__twin, sm = window.__ac.sceneManager, gl = sm.renderer.getContext();
  if (!T || typeof T.loop !== 'function') return null;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, realRaf = window.requestAnimationFrame;
  const realNow = performance.now.bind(performance), realDate = Date.now, realRandom = Math.random;
  const t0 = realNow(), d0 = realDate();
  let s = 12345;
  performance.now = () => t0; Date.now = () => d0;
  Math.random = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
  const hadOwn = Object.prototype.hasOwnProperty.call(sm, 'render'), prev = sm.render;
  let buf = null;
  sm.render = function () { const r = prev.apply(this, arguments); if (buf) gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf); return r; };
  try {
    for (let i = 0; i <= ${warm}; i++) {
      if (i === ${warm}) buf = new Uint8Array(w * h * 4);
      window.requestAnimationFrame = () => 0;
      try { T.loop(t0); } finally { window.requestAnimationFrame = realRaf; }
    }
  } finally { if (hadOwn) sm.render = prev; else delete sm.render; performance.now = realNow; Date.now = realDate; Math.random = realRandom; }
  (window.__shots = window.__shots || {})[${JSON.stringify(slot)}] = { w, h, buf };
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d'), img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) img.data.set(buf.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
  ctx.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
})()`;

/** Page task: pixels of shot `a` that differ from shot `b` (any channel), those over 8/255, the largest channel delta and the bounding box of the differing ones. */
export const compareJs = (a: string, b: string): string => `(() => {
  const A = window.__shots[${JSON.stringify(a)}], B = window.__shots[${JSON.stringify(b)}];
  let n = 0, big = 0, max = 0, x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
  for (let i = 0; i < A.buf.length; i += 4) {
    const d = Math.max(Math.abs(A.buf[i] - B.buf[i]), Math.abs(A.buf[i + 1] - B.buf[i + 1]), Math.abs(A.buf[i + 2] - B.buf[i + 2]));
    if (d === 0) continue;
    n++; if (d > 8) big++; if (d > max) max = d;
    const p = i / 4, x = p % A.w, y = (p / A.w) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return { differing: n, over8: big, maxChannelDelta: max, bbox: n ? [x0, y0, x1, y1] : null, pixels: A.w * A.h };
})()`;

const SET_SKY_JS = (on: boolean): string => `(() => { const k = window.__ac.acgl2.knobs; k.sky = ${on}; k.skyClouds = ${on}; k.skyDetail = ${on}; k.skyVeil = ${on}; })()`;

const READ_JS = `(() => {
  const h = window.__ac.acgl2, k = h.knobs, ac = window.__ac;
  const fx = ac.gfx && ac.gfx.get ? ac.gfx.get().effects : null;
  return { enabled: h.enabled, draws: h.stats.draws, threeOff: k.threeOff, sky: k.sky, skyClouds: k.skyClouds, skyDetail: k.skyDetail, skyVeil: k.skyVeil, threeSky: k.threeSky, legacyPrepass: k.legacyPrepass,
    layers: fx ? { sky: !!fx.sky, clouds: !!fx.clouds, skydetail: !!fx.skydetail } : null, search: [...new URLSearchParams(location.search)].filter(([k]) => k.startsWith('acgl2')).map(([k, v]) => k + '=' + v).join('&') }; // the acgl2 parameters only: the rest of the game URL is the login
})()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square-classic'), label = flag('label', 'skydef');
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
      if (!went.arrived) { log(`[skydef] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.setAcgl2 === 'function' && window.__ac && window.__ac.acgl2)`);
      if (!has) { log('[skydef] the page has no acgl2 contract'); return 3; }
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[skydef] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) { log('[skydef] the game loop callback was not found'); return 3; }
      await page.evaluate(`window.acDebug.setAcgl2(true)`);
      let built = false;
      for (let i = 0; i < 40 && !built; i++) {
        await page.waitForTimeout(1000);
        built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
      }
      out.built = built;
      await page.waitForTimeout(8000); // the world feed streams its blocks in over frames
      const png = (u: unknown): Buffer => Buffer.from(String(u).replace(/^data:image\/png;base64,/, ''), 'base64');
      const shot = async (name: string, warm = 8): Promise<void> => {
        const url = await page.evaluate(shotTask(warm, name));
        out[`read_${name}`] = await page.evaluate(READ_JS);
        if (typeof url === 'string') writeFileSync(join(dir, `shot-${name}.png`), png(url)); else log(`[skydef] ${name}: no capture`);
      };
      await shot('default');
      await shot('default2');
      const keep = await page.evaluate(`(() => { const k = window.__ac.acgl2.knobs; return [k.sky, k.skyClouds, k.skyDetail, k.skyVeil]; })()`) as boolean[];
      await page.evaluate(SET_SKY_JS(true));
      await shot('forced');
      await page.evaluate(SET_SKY_JS(false));
      await shot('off');
      await page.evaluate(`(() => { const k = window.__ac.acgl2.knobs, v = ${JSON.stringify(keep)}; k.sky = v[0]; k.skyClouds = v[1]; k.skyDetail = v[2]; k.skyVeil = v[3]; })()`);
      // the sky-only frames: acgl2 stops after its sky pass, so what is read is three's pre-pass (or the bare clear) plus acgl2's gradient and sky objects
      await page.evaluate(`window.__ac.acgl2.knobs.stopAfter = 'sky'`);
      await shot('skydefault');
      await shot('skydefault2');
      await page.evaluate(SET_SKY_JS(true));
      await shot('skyforced');
      await page.evaluate(SET_SKY_JS(false));
      await shot('skyoff');
      await page.evaluate(`(() => { const k = window.__ac.acgl2.knobs, v = ${JSON.stringify(keep)}; k.sky = v[0]; k.skyClouds = v[1]; k.skyDetail = v[2]; k.skyVeil = v[3]; k.stopAfter = 'none'; })()`);
      out.skyDefaultVsForced = await page.evaluate(compareJs('skydefault', 'skyforced'));
      out.skyDefaultVsDefault2 = await page.evaluate(compareJs('skydefault', 'skydefault2')); // the noise floor of a sky-only frame
      out.skyDefaultVsOff = await page.evaluate(compareJs('skydefault', 'skyoff'));
      out.skyForcedVsOff = await page.evaluate(compareJs('skyforced', 'skyoff'));
      out.defaultVsForced = await page.evaluate(compareJs('default', 'forced'));
      out.defaultVsDefault2 = await page.evaluate(compareJs('default', 'default2')); // the noise floor
      out.defaultVsOff = await page.evaluate(compareJs('default', 'off'));
      out.forcedVsOff = await page.evaluate(compareJs('forced', 'off'));
      await page.evaluate(`window.acDebug.setAcgl2(false)`);
      writeFileSync(join(dir, 'sky-default.json'), JSON.stringify(out, null, 2) + '\n');
      log(`[skydef] wrote ${join(dir, 'sky-default.json')}`);
      console.log(JSON.stringify(out));
      return 0;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-sky-default-probe\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[skydef] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
