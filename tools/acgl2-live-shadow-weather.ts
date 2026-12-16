/**
 * acgl2-live-shadow-weather: does the High tier's sun shadow draw outdoors in daylight under each sky? A debug-build live probe (the scenario is the Holtburg census spot).
 * One login, then: the scenario's own pin (noon, day group 0), the sky unpinned (the live clock and day group), and a sweep of every day group at noon plus a time-of-day sweep for
 * one group. At each point it reads `gfxDebug.info().shadows` (active, strength, fitted, indoorSkip), the sun record (direction, DAT dir_bright), acgl2's shadow stats and the knob,
 * and the shadow-on frame is shot with the knob on and off. Output: `<runs-dir>/<label>/shadow-weather.json` and PNGs.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-shadow-weather.ts --scenario a9b4-census --label shadow-weather --runs-dir runs-acgl2
 *
 * Exit 0, or 3 when the page has no acgl2 contract. Never reads `location.search`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';

const FRAMES_JS = (n: number): string => `(() => { const T = window.__twin; if (!T || typeof T.loop !== 'function') return false; const realRaf = window.requestAnimationFrame;
  for (let i = 0; i < ${n}; i++) { window.requestAnimationFrame = () => 0; try { T.loop(performance.now()); } finally { window.requestAnimationFrame = realRaf; } } return true; })()`;

/** Page task: run `warm` frames of the game loop, read the last one's pixels back and return them as a PNG data URL (screen orientation) plus the count of pixels darker than the lit baseline slot. */
const shotTask = (warm: number, slot: string): string => `(() => {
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
  (window.__shots = window.__shots || {})[${JSON.stringify(slot)}] = { w, h, buf };
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const ctx = c.getContext('2d'), img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y++) img.data.set(buf.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
  for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
  ctx.putImageData(img, 0, 0);
  return c.toDataURL('image/png');
})()`;

const compareJs = (a: string, b: string): string => `(() => {
  const A = window.__shots[${JSON.stringify(a)}], B = window.__shots[${JSON.stringify(b)}];
  let darker = 0, brighter = 0;
  for (let i = 0; i < A.buf.length; i += 4) {
    const d = (A.buf[i] + A.buf[i + 1] + A.buf[i + 2]) - (B.buf[i] + B.buf[i + 1] + B.buf[i + 2]);
    if (d < -10) darker++; else if (d > 10) brighter++;
  }
  return { darker, brighter };
})()`;

const READ_JS = `(() => {
  const ac = window.__ac, h = ac.acgl2, inst = h && h.debugInstance && h.debugInstance();
  const gd = ac.gfxDebug || window.gfxDebug, g = gd && gd.info ? gd.info() : null;
  const dg = window.acDebug.dayGroup(), sk = ac.skybox, L = ac.skyLights || (sk && sk.lightsRec);
  const num = (v) => (typeof v === 'number' ? Math.round(v * 1e4) / 1e4 : v);
  return { dayGroup: dg.name, dayGroupIndex: dg.index, pinned: dg.pinned, tod: sk ? num(sk.currentTimeOfDay) : null, todFrozen: sk ? !!sk.isTimeOfDayFrozen : null,
    sunDir: L ? Array.from(L.sunDir, num) : null, sunIntensity: L ? num(L.sunIntensity) : null, ambientIntensity: L ? num(L.ambientIntensity) : null,
    knobShadow: h ? h.knobs.shadow : null, enabled: h ? h.enabled : null, shadowStats: inst && inst.shadowStats ? JSON.parse(JSON.stringify(inst.shadowStats)) : null,
    shadows: g && g.shadows ? JSON.parse(JSON.stringify(g.shadows)) : null, gfx: ac.gfx && ac.gfx.get ? ac.gfx.get() : null };
})()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'a9b4-census'), label = flag('label', 'shadow-weather');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000')), holdMs = Number(flag('hold-ms', '2000'));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const out: Record<string, unknown> = { scenario: scenarioName };
    const png = (u: unknown): Buffer => Buffer.from(String(u).replace(/^data:image\/png;base64,/, ''), 'base64');
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[shadow-weather] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      if (!(await page.evaluate(`!!(window.__ac && window.__ac.acgl2)`))) { log('[shadow-weather] the page has no acgl2 contract'); return 3; }
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[shadow-weather] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) { log('[shadow-weather] the game loop callback was not found'); return 3; }
      for (let i = 0; i < 40; i++) {
        await page.waitForTimeout(1000);
        if (await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`)) break;
      }
      await page.waitForTimeout(4000);
      const shoot = async (tag: string): Promise<unknown> => {
        await page.evaluate(`window.__ac.acgl2.knobs.shadow = null`);
        await page.evaluate(FRAMES_JS(8));
        const on = await page.evaluate(READ_JS);
        writeFileSync(join(dir, `${tag}-on.png`), png(await page.evaluate(shotTask(6, `${tag}-on`))));
        await page.evaluate(`window.__ac.acgl2.knobs.shadow = false`);
        await page.evaluate(FRAMES_JS(8));
        writeFileSync(join(dir, `${tag}-off.png`), png(await page.evaluate(shotTask(6, `${tag}-off`))));
        const cmp = await page.evaluate(compareJs(`${tag}-on`, `${tag}-off`));
        await page.evaluate(`window.__ac.acgl2.knobs.shadow = null`);
        return { read: on, onVsOff: cmp };
      };
      const snap = async (): Promise<unknown> => { await page.waitForTimeout(holdMs); return page.evaluate(READ_JS); };
      out.scenarioPin = await shoot('pinned-noon-g0');
      // The live sky: unpin the day group and the clock the scenario pinned.
      await page.evaluate(`window.acDebug.pinDayGroup(null); window.acDebug.freezeTimeOfDay(null)`);
      await page.waitForTimeout(4000);
      out.liveSky = await shoot('live');
      const groups = await page.evaluate(`window.acDebug.dayGroup().groups`) as unknown[];
      out.groups = groups;
      const names = groups.map((g) => (typeof g === 'string' ? g : (g as { dayName?: string; name?: string }).dayName ?? (g as { name?: string }).name ?? String(g)));
      const sweep: unknown[] = [];
      for (let i = 0; i < names.length; i++) {
        await page.evaluate(`window.acDebug.pinDayGroup(${i}); window.acDebug.freezeTimeOfDay(0.5)`);
        await page.waitForTimeout(holdMs);
        await page.evaluate(`window.acDebug.freezeTimeOfDay(0.5)`);
        sweep.push({ i, name: names[i], ...(await snap() as object) });
      }
      out.groupSweepNoon = sweep;
      const todSweep: unknown[] = [];
      for (const t of [0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75]) {
        await page.evaluate(`window.acDebug.pinDayGroup(0); window.acDebug.freezeTimeOfDay(${t})`);
        await page.waitForTimeout(holdMs);
        await page.evaluate(`window.acDebug.freezeTimeOfDay(${t})`);
        todSweep.push({ t, ...(await snap() as object) });
      }
      out.todSweepGroup0 = todSweep;
      writeFileSync(join(dir, 'shadow-weather.json'), JSON.stringify(out, null, 2) + '\n');
      log(`[shadow-weather] wrote ${join(dir, 'shadow-weather.json')}`);
      console.log(JSON.stringify(out));
      return 0;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-shadow-weather\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[shadow-weather] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}
